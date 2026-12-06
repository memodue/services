/**
 * Slack modal view builders for /memodue. Views never include the note link.
 */
import { UNLOCK_PRESETS, formatUnlock, publicQuote } from "./validation.mjs";

export const COMPOSE_CALLBACK = "memodue_compose";
export const CONFIRM_CALLBACK = "memodue_confirm";

/** Required wording for the compose modal (2026-12-05). Use verbatim. */
export const COMPOSE_PRIVACY_WARNING =
  "This is a Solana devnet test service. The text you type here is sent through Slack to the MemoDue Services process, which then seals the note. It is not encrypted in your browser first. Slack, workspace admins, and the person who runs the service may be able to see this text before it is sealed. Do not use this command for anything you cannot afford to have them see. After sealing, Slack can also read the DM that carries the link; bind the note to the recipient's wallet when you can.";

/** Required secret-field hint (2026-12-05). */
export const SECRET_FIELD_HINT =
  "Up to 4096 UTF-8 bytes (Slack's field may cap characters below that). This text passes through Slack and the MemoDue Services process before it is sealed.";

/** Required confirm-step reminder (2026-12-05). */
export const CONFIRM_PRIVACY_REMINDER =
  "The secret text has already passed through Slack and this service. It is not sealed until you confirm.";

function plain(text) {
  return { type: "plain_text", text, emoji: true };
}

function option({ value, label }) {
  return { text: plain(label), value: String(value) };
}

export function composeView({ privateMetadata = "" } = {}) {
  return {
    type: "modal",
    callback_id: COMPOSE_CALLBACK,
    title: plain("MemoDue note"),
    submit: plain("Review quote"),
    close: plain("Cancel"),
    private_metadata: privateMetadata,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: COMPOSE_PRIVACY_WARNING,
        },
      },
      {
        type: "input",
        block_id: "recipient_block",
        label: plain("Recipient"),
        element: {
          type: "users_select",
          action_id: "recipient",
          placeholder: plain("Who should receive the link"),
        },
      },
      {
        type: "input",
        block_id: "wallet_block",
        optional: true,
        label: plain("Recipient wallet (recommended)"),
        hint: plain("Solana address. If set, only this wallet can open the note. If omitted, anyone with the link can open it after unlock."),
        element: {
          type: "plain_text_input",
          action_id: "wallet",
          placeholder: plain("Optional Solana wallet"),
        },
      },
      {
        type: "input",
        block_id: "unlock_block",
        label: plain("Unlock time"),
        element: {
          type: "static_select",
          action_id: "unlock",
          placeholder: plain("When the note can be opened"),
          options: UNLOCK_PRESETS.map(option),
        },
      },
      {
        type: "input",
        block_id: "custom_unlock_block",
        optional: true,
        label: plain("Custom unlock (optional)"),
        hint: plain("ISO 8601 time or a duration like 2h or 1d. Overrides the menu. The allowed range is set on chain and can change; run quote."),
        element: {
          type: "plain_text_input",
          action_id: "custom_unlock",
          placeholder: plain("e.g. 2h or 2026-12-02T12:00:00Z"),
        },
      },
      {
        type: "input",
        block_id: "secret_block",
        label: plain("Secret text"),
        hint: plain(SECRET_FIELD_HINT),
        element: {
          type: "plain_text_input",
          action_id: "secret",
          multiline: true,
          max_length: 3000,
        },
      },
    ],
  };
}

export function confirmView({ pendingId, userId, channelId, summary, quote }) {
  const shown = publicQuote(quote);
  const feeLine =
    shown.feeLamports != null
      ? `Create fee from MemoDue quote: ${shown.feeLamports} lamports` +
        (shown.feeSol != null ? ` (${shown.feeSol} devnet SOL)` : "")
      : "Create fee: see the live MemoDue quote (not shown as a fixed price).";
  const readLine =
    shown.readFeeLamports != null
      ? `Read fee from MemoDue quote: ${shown.readFeeLamports} lamports (paid later by the reader).`
      : "Read fee: whatever the live MemoDue quote returns at read time.";
  const bindLine = summary.bound
    ? `Bound to wallet \`${summary.readerWallet}\`.`
    : ":warning: No recipient wallet. Anyone who has the link can open the note after unlock.";
  const warningLine = shown.warning ? `\n:warning: ${shown.warning}` : "";

  const text = [
    CONFIRM_PRIVACY_REMINDER,
    `Recipient: <@${summary.recipientUserId}>`,
    bindLine,
    `Unlocks at ${formatUnlock(summary.unlockUnix, summary.unlockAt)}`,
    feeLine,
    readLine,
    "These are live MemoDue protocol fees from `quote`. They are protocol costs, not a service price.",
    "On confirm, the service wallet pays the create fee, the note is sealed, and the *recipient* is DMed the link. You will see the note account and unlock time only — not the link.",
  ].join("\n");

  return {
    type: "modal",
    callback_id: CONFIRM_CALLBACK,
    title: plain("Confirm seal"),
    submit: plain("Seal and send"),
    close: plain("Cancel"),
    private_metadata: JSON.stringify({ pendingId, userId, channelId }),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: text + warningLine } },
    ],
  };
}
