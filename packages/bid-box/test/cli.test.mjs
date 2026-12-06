import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, run, HELP } from "../src/cli.mjs";
import { writeJson } from "../src/store.mjs";
import { quoteRound, tmp } from "./helpers.mjs";
import { join } from "node:path";

test("parseArgs handles flags, booleans and repeated fields", () => {
  const p = parseArgs(["submit", "--quote-round", "a.json", "--price", "5", "--confirm", "--field", "k=v", "--field", "x=y"]);
  assert.equal(p.cmd, "submit");
  assert.equal(p.flags.confirm, true);
  assert.equal(p.flags.price, "5");
  assert.deepEqual(p.fields, ["k=v", "x=y"]);
  assert.throws(() => parseArgs(["submit", "--price"]), /needs a value/);
  assert.throws(() => parseArgs(["submit", "stray"]), /unexpected/);
});

function capture() {
  const chunks = [];
  return { out: (s) => chunks.push(s), text: () => chunks.join("") };
}

test("help prints usage and exits 0", async () => {
  const io = capture();
  assert.equal(await run(["help"], {}, io), 0);
  assert.equal(io.text(), HELP);
});

test("unknown command and mainnet RPC fail cleanly with JSON", async () => {
  let io = capture();
  assert.equal(await run(["nope"], {}, io), 1);
  assert.equal(JSON.parse(io.text()).ok, false);
  io = capture();
  assert.equal(await run(["tally"], { MEMODUE_RPC_URL: "https://api.mainnet-beta.solana.com" }, io), 1);
  assert.equal(JSON.parse(io.text()).code, "MAINNET_REFUSED");
});

test("tally runs offline from files and refuses before open", async () => {
  const dir = await tmp();
  const a = quoteRound();
  const file = join(dir, "quote-round.json");
  await writeJson(file, a);
  const io = capture();
  assert.equal(await run(["tally", "--quote-round", file], { BIDBOX_DIR: dir }, io), 1);
  assert.equal(JSON.parse(io.text()).code, "NOT_OPENED");
});

test("submit without --confirm is refused before touching the SDK or keys", async () => {
  const dir = await tmp();
  const file = join(dir, "quote-round.json");
  await writeJson(file, quoteRound());
  const io = capture();
  const code = await run(["submit", "--quote-round", file, "--price", "5"], { BIDBOX_DIR: dir, MEMODUE_TOOLS_SDK: "/nonexistent/sdk.mjs" }, io);
  assert.equal(code, 1);
  assert.equal(JSON.parse(io.text()).code, "CONFIRM_REQUIRED");
});
