import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  toHumanReadLink,
  formatDmText,
  formatDmPayload,
  formatRelativeTime,
  formatLocalTime,
  countKeyFragments,
  HUMAN_READ_ORIGIN,
  HUMAN_READ_PATH,
  DISPLAY_TIME_ZONE,
  DOCUMENTED_READ_FEE,
} from "../src/dm-text.mjs";

const ACCOUNT = "NoteAccount11111111111111111111111111111";
const SECRET_LINK = `https://devnet.memodue.com/index.html?account=${ACCOUNT}#k=SUPERSECRET&g=WRAPWRAP`;
const READ_LINK = `${HUMAN_READ_ORIGIN}${HUMAN_READ_PATH}?account=${ACCOUNT}#k=SUPERSECRET&g=WRAPWRAP`;
const NOW = 1_700_000_000;
const UNLOCK = NOW + 120;
const EXPIRY = UNLOCK + 86400;

describe("toHumanReadLink", () => {
  it("rewrites the SDK agent homepage link to the canonical human read page and keeps the fragment", () => {
    assert.equal(toHumanReadLink(SECRET_LINK), READ_LINK);
    assert.equal(
      toHumanReadLink(`https://devnet.memodue.com/index.html?account=${ACCOUNT}#k=SUPERSECRET&g=WRAPWRAP`),
      READ_LINK,
    );
    assert.equal(toHumanReadLink(READ_LINK), READ_LINK);
    assert.match(toHumanReadLink(SECRET_LINK), /devnet\.memodue\.com\/read\.html\?account=/);
    assert.equal(toHumanReadLink(SECRET_LINK).includes("/index.html"), false);
  });

  it("does not move a key onto the official host from an unofficial page", () => {
    const foreign = `https://evil.example/read.html?account=${ACCOUNT}#k=SUPERSECRET&g=WRAPWRAP`;
    assert.equal(toHumanReadLink(foreign), foreign);
  });

  it("rejects a non-URL", () => {
    assert.throws(() => toHumanReadLink("not a url"), /INVALID_ARGUMENT/);
  });
});

describe("time labels", () => {
  it("formats relative times and a Sydney local label", () => {
    assert.equal(formatRelativeTime(NOW + 120, NOW), "in 2 min");
    assert.equal(formatRelativeTime(NOW + 45, NOW), "in 45 sec");
    assert.equal(formatRelativeTime(NOW - 180, NOW), "3 min ago");
    assert.equal(formatRelativeTime(NOW + 7200, NOW), "in 2 hours");
    const local = formatLocalTime(UNLOCK, DISPLAY_TIME_ZONE);
    assert.match(local, /Australia\/Sydney/);
    assert.match(local, /AEDT|AEST|GMT\+1[01]/);
  });
});

describe("formatDmPayload", () => {
  it("builds a human and agent DM with a single Read this note link to the read page", () => {
    const payload = formatDmPayload({
      link: SECRET_LINK,
      unlockUnix: UNLOCK,
      expiryUnix: EXPIRY,
      note: "For the Friday meeting",
      readerBound: true,
      readerWallet: "MemoDueReader111111111111111111111111111",
      nowUnix: NOW,
    });
    const text = payload.text;
    assert.match(text, /A MemoDue note is ready/);
    assert.match(text, /<https:\/\/devnet\.memodue\.com\/read\.html\?account=NoteAccount11111111111111111111111111111#k=SUPERSECRET&g=WRAPWRAP\|Read this note>/);
    assert.match(text, /Unlocks /);
    assert.match(text, /Australia\/Sydney/);
    assert.match(text, /\(in 2 min\)/);
    assert.match(text, /UTC: 2023-11-14T22:15:20.000Z/);
    assert.match(text, /Readable until /);
    assert.match(text, /For the Friday meeting/);
    assert.match(text, new RegExp(DOCUMENTED_READ_FEE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(text, /bound to one wallet/);
    assert.match(text, /memodue_read_note/);
    assert.match(text, /agent\/cli\.mjs read --link-file/);
    assert.equal(text.includes("It unlocks at 2023-"), false);
    assert.equal((text.match(/#k=SUPERSECRET/g) || []).length, 1);
    assert.equal(countKeyFragments(text), 1);
    assert.equal(text.includes("https://devnet.memodue.com/index.html"), false);

    const blockMrkdwn = payload.blocks
      .map((b) => b.text?.text || "")
      .join("\n");
    assert.equal(countKeyFragments(blockMrkdwn), 1);
    assert.match(blockMrkdwn, /Read this note/);
    assert.equal(blockMrkdwn.includes("#k=SUPERSECRET&g=WRAPWRAP"), true);
    assert.equal(payload.blocks[0].type, "header");
    assert.equal(payload.readLink, READ_LINK);
  });

  it("warns when the note is not reader-bound, and formatDmText matches the payload text", () => {
    const payload = formatDmPayload({
      link: SECRET_LINK,
      unlockUnix: UNLOCK,
      nowUnix: NOW,
      readerBound: false,
    });
    assert.match(payload.text, /not bound to a wallet/);
    assert.equal(formatDmText({
      link: SECRET_LINK,
      unlockUnix: UNLOCK,
      nowUnix: NOW,
      readerBound: false,
    }), payload.text);
    assert.equal(countKeyFragments(payload.text), 1);
  });
});

describe("automated-tool disclosure", () => {
  it("says the DM was sent by an automated tool on behalf of the sender", () => {
    const text = formatDmText({
      unlockUnix: UNLOCK,
      expiryUnix: EXPIRY,
      link: SECRET_LINK,
      readerBound: true,
      readerWallet: "Reader11111111111111111111111111111111111",
      nowUnix: NOW,
    });
    assert.match(text, /Sent by an automated tool on behalf of the sender/);
    const named = formatDmText({
      unlockUnix: UNLOCK,
      expiryUnix: EXPIRY,
      link: SECRET_LINK,
      nowUnix: NOW,
      senderLabel: "Alex",
    });
    assert.match(named, /Sent by an automated tool on behalf of Alex/);
  });
});
