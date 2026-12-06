import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOLS, handle, setTestHooks, resetTestHooks } from "../src/mcp.mjs";
import { pickWinner } from "../src/core.mjs";
import { REQUESTER } from "./helpers.mjs";

afterEach(() => resetTestHooks());

describe("pickWinner (ported from agent-bid-box)", () => {
  it("picks the lowest price and skips a failed reveal", () => {
    const award = pickWinner({
      bids: [
        { ok: true, account: "AccA", plaintext: '{"price": 9}' },
        { ok: true, account: "AccB", plaintext: '{"price": 3}' },
        { ok: false, account: "AccC", phase: "waiting", reason: "late" },
      ],
      rules: { win: "lowest" },
    });
    assert.equal(award.ok, true);
    assert.equal(award.winner.account, "AccB");
    assert.equal(award.winner.price, 3);
    assert.equal(award.skipped.length, 1);
    assert.match(award.settlement, /does not hold or move funds/);
  });

  it("picks the highest price when asked, and reports ties by account", () => {
    const high = pickWinner({
      bids: [
        { ok: true, account: "Zzz", plaintext: '{"price": 5}' },
        { ok: true, account: "Aaa", plaintext: '{"price": 5}' },
        { ok: true, account: "Mid", plaintext: "1" },
      ],
      rules: { win: "highest" },
    });
    assert.equal(high.tie, true);
    assert.equal(high.winner.account, "Aaa");
    assert.equal(high.tied.length, 2);
  });
});

describe("MCP surface (ported from agent-bid-box)", () => {
  it("lists the bid-box tools and open-quote-round does not spend", async () => {
    const names = TOOLS.map((t) => t.name).sort();
    assert.deepEqual(names.sort(), ["bidbox_deliver_bid", "bidbox_get_quote_round", "bidbox_open_quote_round", "bidbox_pick_winner", "bidbox_reveal_bids", "bidbox_submit_bid", "memodue_bidbox_overview"].sort());
    const dir = await mkdtemp(join(tmpdir(), "bidbox-mcp-"));
    setTestHooks({ dataDir: dir });
    const listed = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(listed.result.tools.length, 7);
    const opened = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "bidbox_open_quote_round",
        arguments: { requester: REQUESTER, revealAt: new Date(Date.now() + 3600 * 1000).toISOString() },
      },
    });
    assert.equal(opened.result.isError, false);
    const body = JSON.parse(opened.result.content[0].text);
    assert.ok(body.quoteRoundId.startsWith("bidbox_"));
    assert.equal(body.rules.onDuplicate, "last");
    assert.equal(JSON.stringify(body).includes("#k="), false);
    await rm(dir, { recursive: true, force: true });
  });

  it("initialize advertises devnet-only instructions", async () => {
    const res = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    assert.match(res.result.instructions, /Devnet/);
    assert.equal(res.result.serverInfo.name, "memodue-bid-box");
    assert.match(res.result.instructions, /last one counts/);
  });

  it("submit without confirm is refused before touching the SDK", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bidbox-mcp-"));
    setTestHooks({ dataDir: dir });
    const opened = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "bidbox_open_quote_round", arguments: { requester: REQUESTER, revealAt: new Date(Date.now() + 3600 * 1000).toISOString() } },
    });
    const quoteRoundId = JSON.parse(opened.result.content[0].text).quoteRoundId;
    const res = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "bidbox_submit_bid", arguments: { quoteRoundId, text: '{"price":1}' } },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /CONFIRM_REQUIRED/);
    await rm(dir, { recursive: true, force: true });
  });
});
