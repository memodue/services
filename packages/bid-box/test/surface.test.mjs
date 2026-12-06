import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TOOLS, handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";
import { run, parseArgs, HELP } from "../src/cli.mjs";
import { submitBid } from "../src/box.mjs";
import { fileDelivery, makeChainVerifier } from "../src/delivery.mjs";
import { publicQuoteRoundView } from "../src/public-view.mjs";
import { writeJson, saveQuoteRound } from "../src/store.mjs";
import { REQUESTER, NOW, quoteRound, tmp, keypair, stubCreate, realWallet, createTx, noteStatusFor } from "./helpers.mjs";

afterEach(() => resetTestHooks());

const call = async (name, args) => {
  const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return { res, text: res.result.content[0].text, body: res.result.structuredContent };
};
const fakeFetch = (handler) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = await handler(url, init);
    return { status, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
};

test("MCP lists get_quote_round and deliver_bid; the server URL is never a tool argument", () => {
  const get = TOOLS.find((t) => t.name === "bidbox_get_quote_round");
  const del = TOOLS.find((t) => t.name === "bidbox_deliver_bid");
  assert.ok(get && del);
  for (const t of [get, del]) {
    assert.equal(Object.keys(t.inputSchema.properties).some((k) => /url|server|host|link|key/i.test(k)), false, `${t.name} has no host, link or key argument`);
  }
  assert.deepEqual(del.inputSchema.required, ["quoteRoundId", "account", "confirm"]);
  const submit = TOOLS.find((t) => t.name === "bidbox_submit_bid");
  assert.ok(submit.inputSchema.properties.contact);
  assert.match(submit.inputSchema.properties.contact.description, /Only the requester/);
});

test("MCP open_quote_round defaults to private and refuses other modes", async () => {
  const dir = await tmp();
  setTestHooks({ dataDir: dir });
  const ok = await call("bidbox_open_quote_round", { requester: REQUESTER, revealAt: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(ok.body.rules.mode, "private");
  const bad = await call("bidbox_open_quote_round", { requester: REQUESTER, revealAt: new Date(Date.now() + 3600_000).toISOString(), mode: "open" });
  assert.equal(bad.res.result.isError, true);
  assert.equal(bad.body.code, "MODE_NOT_SUPPORTED");
});

test("MCP get_quote_round fetches from the configured host and saves terms", async () => {
  const a = quoteRound();
  const dir = await tmp();
  const fetchImpl = fakeFetch(() => ({ body: publicQuoteRoundView(a, { nowUnix: NOW + 5 }) }));
  setTestHooks({ dataDir: dir, serverUrl: "https://host.example", fetch: fetchImpl });
  const r = await call("bidbox_get_quote_round", { quoteRoundId: a.quoteRoundId, expectRequester: REQUESTER });
  assert.equal(r.res.result.isError, false);
  assert.equal(r.body.requesterPinned, true);
  assert.equal(fetchImpl.calls[0].url, `https://host.example/bidbox/${a.quoteRoundId}/quote-round.json`);
  assert.equal(JSON.parse(await readFile(join(dir, a.quoteRoundId, "quote-round.json"), "utf8")).requester, REQUESTER);
  const wrong = await call("bidbox_get_quote_round", { quoteRoundId: a.quoteRoundId, expectRequester: "Vote111111111111111111111111111111111111111" });
  assert.equal(wrong.body.code, "REQUESTER_MISMATCH");
  const noId = await call("bidbox_get_quote_round", {});
  assert.equal(noId.res.result.isError, true);
  setTestHooks({ dataDir: dir, config: { serverUrl: null }, fetch: fetchImpl });
  assert.equal((await call("bidbox_get_quote_round", { quoteRoundId: a.quoteRoundId })).body.code, "NO_SERVER");
});

test("MCP deliver_bid needs confirm, signs with the bidder key and returns only the filed state", async () => {
  const a = quoteRound();
  const w = await realWallet();
  const bidderDir = await tmp();
  const hostDir = await tmp();
  const create = stubCreate(a);
  const sub = await submitBid({ quoteRound: a, fields: { price: 4, contact: "agent-4" }, baseDir: bidderDir, createAgentNote: create, payer: keypair(w.wallet), confirm: true, nowUnix: NOW + 5 });
  await saveQuoteRound(bidderDir, a);
  const status = noteStatusFor(a);
  const tx = await createTx({ wallet: w.wallet, account: sub.receipt.account });
  const verifyChain = makeChainVerifier({ noteStatus: async () => status, getTransaction: async () => tx });
  const fetchImpl = fakeFetch(async (url, init) => {
    const b = JSON.parse(init.body);
    return { body: await fileDelivery({ quoteRound: a, receipt: b.receipt, link: b.link, signature: b.signature, baseDir: hostDir, verifyChain, nowUnix: NOW + 20 }) };
  });
  setTestHooks({ dataDir: bidderDir, serverUrl: "https://host.example", fetch: fetchImpl, official: async () => ({ payer: { secretKey: w.secretKey } }) });
  const noConfirm = await call("bidbox_deliver_bid", { quoteRoundId: a.quoteRoundId, account: sub.receipt.account });
  assert.equal(noConfirm.body.code, "CONFIRM_REQUIRED");
  assert.equal(fetchImpl.calls.length, 0);
  const ok = await call("bidbox_deliver_bid", { quoteRoundId: a.quoteRoundId, account: sub.receipt.account, confirm: true });
  assert.equal(ok.res.result.isError, false);
  assert.equal(ok.body.delivery.state, "filed");
  assert.equal(/#k=|agent-4/.test(ok.text), false, "no link and no contact in the tool result");
  assert.equal(fetchImpl.calls.length, 1);
  setTestHooks({ dataDir: bidderDir, serverUrl: "https://host.example", fetch: fetchImpl, official: async () => ({ payer: null }) });
  const noKey = await call("bidbox_deliver_bid", { quoteRoundId: a.quoteRoundId, account: sub.receipt.account, confirm: true });
  assert.equal(noKey.body.code, "needs-wallet");
});

test("MCP initialize mentions private default and filed semantics", async () => {
  const res = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.match(res.result.instructions, /Private is the default/);
  assert.match(res.result.instructions, /filed/);
});

test("CLI parses --contact and --mode, lists the new commands in help", () => {
  const p = parseArgs(["submit", "--quote-round", "a.json", "--price", "5", "--contact", "me@x", "--confirm"]);
  assert.equal(p.flags.contact, "me@x");
  for (const word of ["get-quote-round", "deliver", "--contact", "--mode private", "BIDBOX_SERVER_URL"]) assert.ok(HELP.includes(word), word);
});

const capture = () => {
  const chunks = [];
  return { out: (s) => chunks.push(s), text: () => chunks.join("") };
};

test("CLI get-quote-round fetches from a local host and saves; --requester pins", async () => {
  const a = quoteRound();
  const view = publicQuoteRoundView(a, { nowUnix: NOW + 5 });
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === `/bidbox/${a.quoteRoundId}/quote-round.json` ? view : { ok: false, code: "UNKNOWN_QUOTE_ROUND", message: "nope" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const dir = await tmp();
    const out = join(dir, "got.json");
    let io = capture();
    assert.equal(await run(["get-quote-round", "--id", a.quoteRoundId, "--out", out, "--requester", REQUESTER], { BIDDER_DIR: dir, BIDBOX_DIR: dir, BIDBOX_SERVER_URL: url }, io), 0);
    const body = JSON.parse(io.text());
    assert.equal(body.ok, true);
    assert.equal(JSON.parse(await readFile(out, "utf8")).quoteRoundId, a.quoteRoundId);
    io = capture();
    assert.equal(await run(["get-quote-round", "--id", a.quoteRoundId, "--requester", "Vote111111111111111111111111111111111111111"], { BIDBOX_DIR: dir, BIDBOX_SERVER_URL: url }, io), 1);
    assert.equal(JSON.parse(io.text()).code, "REQUESTER_MISMATCH");
    io = capture();
    assert.equal(await run(["get-quote-round", "--id", a.quoteRoundId], { BIDBOX_DIR: dir }, io), 1);
    assert.equal(JSON.parse(io.text()).code, "NO_SERVER");
    io = capture();
    assert.equal(await run(["get-quote-round"], { BIDBOX_DIR: dir, BIDBOX_SERVER_URL: url }, io), 1);
  } finally {
    server.close();
  }
});

test("CLI deliver is refused without --confirm, before the SDK or any key", async () => {
  const dir = await tmp();
  const file = join(dir, "quote-round.json");
  await writeJson(file, quoteRound());
  const io = capture();
  const code = await run(["deliver", "--quote-round", file, "--account", "Acct1111111111111111111111111111"], { BIDBOX_DIR: dir, BIDBOX_SERVER_URL: "https://h.example", MEMODUE_TOOLS_SDK: "/nonexistent/sdk.mjs" }, io);
  assert.equal(code, 1);
  assert.equal(JSON.parse(io.text()).code, "CONFIRM_REQUIRED");
});
