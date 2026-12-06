/**
 * Thin Slack Web API client. Callers must not log payloads that may contain a note link.
 */
const SLACK_API = "https://slack.com/api";

export function createSlackClient({ token, fetchImpl = fetch, log = null } = {}) {
  async function api(method, body) {
    if (!token) {
      const err = new Error("SLACK_BOT_TOKEN is not configured");
      err.code = "SLACK_NOT_CONFIGURED";
      throw err;
    }
    const res = await fetchImpl(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    let data;
    try {
      data = await res.json();
    } catch {
      data = { ok: false, error: `slack_http_${res.status}` };
    }
    if (!res.ok || !data?.ok) {
      const err = new Error(`Slack API ${method} failed`);
      err.code = "SLACK_API";
      err.slackError = data?.error || `http_${res.status}`;
      log?.error(`Slack API ${method} failed: ${err.slackError}`);
      throw err;
    }
    return data;
  }

  return {
    viewsOpen({ triggerId, view }) {
      return api("views.open", { trigger_id: triggerId, view });
    },
    conversationsOpen({ userId }) {
      return api("conversations.open", { users: userId });
    },
    chatPostMessage({ channel, text, ...rest }) {
      return api("chat.postMessage", {
        channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
        ...rest,
      });
    },
    chatPostEphemeral({ channel, user, text, ...rest }) {
      return api("chat.postEphemeral", {
        channel,
        user,
        text,
        unfurl_links: false,
        unfurl_media: false,
        ...rest,
      });
    },
  };
}
