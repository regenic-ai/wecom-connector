const assert = require("node:assert/strict");
const { verifyPollConnectorConformance } = require("@regenic/connector-test-utils");
const { afterEach, beforeEach, describe, it } = require("node:test");
const { WeComChatPollConnector, messageCursor, setWeComCliSessionsForTests } = require("../dist/index.js");

describe("WeComChatPollConnector", () => {
  beforeEach(() => {
    setWeComCliSessionsForTests([]);
  });

  afterEach(() => {
    setWeComCliSessionsForTests(undefined);
  });

  it("pages forward from the cursor and stays stable", async () => {
    const messages = [
      message("m1", 10, "第一句"),
      message("m2", 20, "第二句"),
    ];
    const connector = new WeComChatPollConnector(fakeClient(messages), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      conversation_name: "工程群",
      chat_mode: "group",
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const report = await verifyPollConnectorConformance({
      connector,
      cursor: null,
      connector_id: "wecom-1",
      source: "wecom",
    });
    assert.equal(report.record_count, 2);
    const page = await connector.poll(null);
    assert.equal(page.has_more, false);
    assert.equal(page.poll_hint.live_seeded, true);
    assert.equal(page.poll_hint.history_pending, false);
    assert.equal(page.next_cursor, messageCursor(messages[1]));
    assert.equal(page.batch.records[0].external_id, "wr-1:m1");
    assert.equal(page.batch.records[0].thread.id, "wecom:wr-1");
    assert.equal(page.batch.records[0].scope.id, "wr-1");
    assert.equal(page.batch.records[0].scope.name, "工程群");
    assert.equal(page.batch.records[0].actor.display_name, "小微");
    const next = await connector.poll({ value: page.next_cursor });
    assert.equal(next.batch.records.length, 0);
    assert.equal(next.next_cursor, page.next_cursor);
  });

  it("reports another live page when the buffer is longer than the page", async () => {
    const connector = new WeComChatPollConnector(
      fakeClient([message("m1", 10, "一"), message("m2", 20, "二"), message("m3", 30, "三")]),
      {
        connector_id: "wecom-1",
        org_id: "local-owner",
        conversation_id: "wr-1",
        page_size: 2,
        now: () => "2026-10-14T00:00:00.000Z",
      },
    );
    const page = await connector.poll(null);
    assert.equal(page.batch.records.length, 2);
    assert.equal(page.has_more, true);
    assert.deepEqual(
      page.batch.records.map((record) => record.external_id),
      ["wr-1:m1", "wr-1:m2"],
    );
  });

  it("keys the session by the group id and titles it with the group name", async () => {
    setWeComCliSessionsForTests([
      { chat_id: "wr-1", chat_name: "产品群", chat_type: "group" },
    ]);
    const connector = new WeComChatPollConnector(fakeClient([message("m1", 10, "一")]), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      conversation_name: "测试名字",
      chat_mode: "group",
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const page = await connector.poll(null);
    const record = page.batch.records[0];
    assert.equal(record.external_id, "wr-1:m1");
    assert.equal(record.thread.id, "wecom:wr-1");
    assert.equal(record.scope.id, "wr-1");
    assert.equal(record.scope.name, "产品群");
  });

  it("reads the local inbox on an older page", async () => {
    const connector = new WeComChatPollConnector(fakeClient([message("m1", 10, "一")]), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const page = await connector.poll(null, { older: true });
    assert.equal(page.batch.records.length, 1);
    assert.equal(page.batch.records[0].external_id, "wr-1:m1");
    assert.equal(page.has_more, false);
    assert.equal(page.poll_hint.live_seeded, true);
  });

  it("does not mark an empty older page as caught up", async () => {
    const connector = new WeComChatPollConnector(fakeClient([]), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const page = await connector.poll({ value: "cursor" }, { older: true });
    assert.equal(page.batch.records.length, 0);
    assert.equal(page.has_more, false);
    assert.equal(page.poll_hint.live_seeded, false);
    assert.equal(page.poll_hint.history_pending, true);
    assert.equal(page.next_cursor, "cursor");
  });

  it("treats an empty user history page as the end of scroll-up", async () => {
    const connector = new WeComChatPollConnector(fakeClient([]), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const page = await connector.poll({ value: "cursor" }, { older: true, before: "2026-10-13T00:00:00.000Z" });
    assert.equal(page.batch.records.length, 0);
    assert.equal(page.has_more, false);
    assert.equal(page.poll_hint.live_seeded, true);
    assert.equal(page.poll_hint.history_pending, false);
  });

  it("pages older messages before the on-screen anchor", async () => {
    const messages = [
      message("m1", 10, "一"),
      message("m2", 20, "二"),
      message("m3", 30, "三"),
      message("m4", 40, "四"),
    ];
    const connector = new WeComChatPollConnector(fakeClient(messages), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      page_size: 2,
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const first = await connector.poll({ value: "live" }, {
      older: true,
      before: new Date(40).toISOString(),
      before_external_id: "wr-1:m4",
    });
    assert.deepEqual(
      first.batch.records.map((record) => record.external_id),
      ["wr-1:m2", "wr-1:m3"],
    );
    assert.equal(first.has_more, true);
    assert.equal(first.poll_hint.history_pending, true);
    const second = await connector.poll({ value: "live" }, {
      older: true,
      before: new Date(20).toISOString(),
      before_external_id: "wr-1:m2",
    });
    assert.deepEqual(
      second.batch.records.map((record) => record.external_id),
      ["wr-1:m1"],
    );
    assert.equal(second.has_more, false);
    assert.equal(second.poll_hint.history_pending, false);
  });

  it("pages same-timestamp history by message id without repeating later rows", async () => {
    const messages = [
      message("m1", 50, "一"),
      message("m2", 50, "二"),
      message("m3", 50, "三"),
      message("m4", 50, "四"),
      message("m5", 50, "五"),
    ];
    const connector = new WeComChatPollConnector(fakeClient(messages), {
      connector_id: "wecom-1",
      org_id: "local-owner",
      conversation_id: "wr-1",
      page_size: 2,
      now: () => "2026-10-14T00:00:00.000Z",
    });
    const anchorAt = new Date(50).toISOString();
    const first = await connector.poll({ value: "live" }, {
      older: true,
      before: anchorAt,
      before_external_id: "wr-1:m5",
    });
    assert.deepEqual(
      first.batch.records.map((record) => record.external_id),
      ["wr-1:m3", "wr-1:m4"],
    );
    assert.equal(first.has_more, true);
    const second = await connector.poll({ value: "live" }, {
      older: true,
      before: anchorAt,
      before_external_id: "wr-1:m3",
    });
    assert.deepEqual(
      second.batch.records.map((record) => record.external_id),
      ["wr-1:m1", "wr-1:m2"],
    );
    assert.equal(second.has_more, false);
    assert.equal(second.poll_hint.history_pending, false);
    const third = await connector.poll({ value: "live" }, {
      older: true,
      before: anchorAt,
      before_external_id: "wr-1:m1",
    });
    assert.deepEqual(third.batch.records, []);
    assert.equal(third.has_more, false);
    assert.equal(third.poll_hint.history_pending, false);
  });
});

function message(msgId, createAt, text) {
  return {
    msg_id: msgId,
    conversation_id: "wr-1",
    conversation_title: "工程群",
    chat_mode: "group",
    create_at: createAt,
    sender_id: "user-1",
    sender_label: "小微",
    text,
    msg_type: "text",
  };
}

function fakeClient(messages) {
  return {
    async ensureConnected() {},
    describeConversation() {
      return { conversation_id: "wr-1", name: "工程群", chat_mode: "group" };
    },
    async listRecentConversations() {
      return [{ conversation_id: "wr-1", name: "工程群", chat_mode: "group" }];
    },
    async listMessages({ after, before, before_external_id, limit }) {
      if (before) {
        const beforeMs = Date.parse(before);
        const boundary = before_external_id?.trim();
        const prefix = "wr-1:";
        const anchorMsgId = boundary
          ? (boundary.startsWith(prefix) ? boundary.slice(prefix.length) : boundary)
          : undefined;
        const older = messages.filter((item) => {
          if (!anchorMsgId) return item.create_at < beforeMs;
          return item.create_at < beforeMs
            || (item.create_at === beforeMs && item.msg_id.localeCompare(anchorMsgId) < 0);
        });
        return older.slice(Math.max(0, older.length - limit));
      }
      const filtered = after
        ? messages.filter((item) => messageCursor(item) > after)
        : messages;
      return filtered.slice(0, limit);
    },
    async sendText() {
      return { message_id: "req-1" };
    },
  };
}
