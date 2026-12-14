const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, beforeEach, describe, it } = require("node:test");
const { createHost, definePlugin } = require("@regenic/plugin-host");
const {
  MemoryConnectorRegistry,
  MemoryEgressRegistry,
  verifyChannelDriverConformance,
} = require("@regenic/connector-test-utils");
const { ChannelDriverError } = require("@regenic/connector-contract");
const {
  WeComApiError,
  WeComChatEgress,
  acceptWeComFrame,
  clearWeComInboxForTests,
  resetWeComClientsForTests,
  setWeComClientForTests,
  setWeComCliLoginForTests,
  setWeComCliSessionsForTests,
  setWeComInboxRootForTests,
  wecomChatDriver,
  wecomChatPlugin,
} = require("../dist/index.js");

describe("wecomChatPlugin", () => {
  it("registers one stream and one egress adapter per conversation", async () => {
    const host = await createHost();
    const connectors = new MemoryConnectorRegistry();
    const egress = new MemoryEgressRegistry();
    await host.plugin(definePlugin({
      name: "registries",
      apply(ctx) {
        ctx.provide("connectors", connectors);
        ctx.provide("egress", egress);
      },
    }));
    const mounted = await host.plugin(wecomChatPlugin, {
      installation_id: "wecom-1",
      org_id: "local-owner",
      client: fakeClient(),
      conversations: [
        { conversation_id: "wr-1", name: "工程群", chat_mode: "group" },
        { conversation_id: "user-2", name: "小微", chat_mode: "p2p", peer_user_id: "user-2" },
      ],
    });
    assert.deepEqual(
      connectors.listStreams("wecom-1").map((stream) => stream.thread_id),
      ["wecom:wr-1", "wecom:user-2"],
    );
    assert.equal(egress.get("wecom-1", "chat:user-2")?.source, "wecom");
    await mounted.dispose();
    assert.equal(connectors.listStreams("wecom-1").length, 0);
    assert.equal(egress.get("wecom-1", "chat:user-2"), undefined);
    await host.dispose();
  });
});

describe("WeComChatEgress", () => {
  it("sends text and refuses an attachment", async () => {
    const calls = [];
    const egress = new WeComChatEgress(fakeClient(calls), {
      installation_id: "wecom-1",
      conversation_id: "wr-1",
      chat_mode: "group",
    });
    const receipt = await egress.send({
      installation_id: "wecom-1",
      content: [{ role: "body", media_type: "text/plain", text: "收到" }],
    });
    assert.equal(receipt.rpc_id, "req-1");
    assert.deepEqual(calls, [{ conversation_id: "wr-1", chat_mode: "group", text: "收到" }]);
    await assert.rejects(
      () => egress.send({
        installation_id: "wecom-1",
        content: [{
          role: "attachment",
          media_type: "image/png",
          bytes: new Uint8Array([1]),
        }],
      }),
      (error) => error instanceof WeComApiError,
    );
  });
});

describe("wecomChatDriver", () => {
  beforeEach(() => {
    setWeComCliLoginForTests(() => {});
    setWeComCliSessionsForTests([]);
  });

  afterEach(() => {
    resetWeComClientsForTests();
    setWeComCliLoginForTests(undefined);
    setWeComCliSessionsForTests(undefined);
  });

  it("keeps the bot secret out of stored config and logs wecom-cli in with it", () => {
    const written = [];
    const loggedIn = [];
    setWeComCliLoginForTests((input) => {
      loggedIn.push(input);
    });
    const installed = wecomChatDriver.install({
      id: "wecom-1",
      org_id: "local-owner",
      config: {
        bot_id: "bot-1",
        bot_secret: "secret-value",
        selection: "recent",
        kinds: ["group"],
      },
      now: "2026-10-14T00:00:00.000Z",
      secrets: {
        async read() {
          return undefined;
        },
        write(ref, secret) {
          written.push({ ref, secret });
        },
      },
    });
    assert.equal(installed.config.bot_secret, undefined);
    assert.equal(installed.config.bot_id, "bot-1");
    assert.equal(installed.config.selection, "recent");
    assert.equal(installed.credentials_ref, "keychain:wecom-chat");
    assert.equal(JSON.stringify(installed).includes("secret-value"), false);
    assert.deepEqual(written, [{
      ref: { service: "regenic-wecom-chat", account: "wecom-1:bot_secret" },
      secret: "secret-value",
    }]);
    assert.deepEqual(loggedIn, [{ botId: "bot-1", secret: "secret-value" }]);
    verifyChannelDriverConformance({
      driver: wecomChatDriver,
      enabled: installed,
      disabled: { ...installed, status: "disabled" },
    });
    assert.deepEqual(wecomChatDriver.capabilities(installed), {
      sync: true,
      reply: true,
      create: false,
      list_title: "conversation",
      hydrate_on_open: true,
    });
  });

  it("requires a conversation id when the install picks conversations", () => {
    assert.throws(
      () => wecomChatDriver.install({
        id: "wecom-1",
        org_id: "local-owner",
        config: { bot_id: "bot-1", selection: "pick" },
        now: "2026-10-14T00:00:00.000Z",
      }),
      (error) => error instanceof ChannelDriverError && error.code === "invalid_config",
    );
  });

  it("mounts discovered conversations and sends through the mounted egress", async () => {
    setWeComClientForTests({
      async ensureConnected() {},
      describeConversation(conversationId) {
        return { conversation_id: conversationId, name: "工程群", chat_mode: "group" };
      },
      async listRecentConversations() {
        return [{ conversation_id: "wr-1", name: "工程群", chat_mode: "group" }];
      },
      async listMessages() {
        return [];
      },
      async sendText() {
        return { message_id: "req-1" };
      },
    });
    const { host, connectors, egress, facade } = await mountedHost();
    const installed = wecomChatDriver.install({
      id: "wecom-1",
      org_id: "local-owner",
      config: { bot_id: "bot-1", selection: "recent" },
      now: "2026-10-14T00:00:00.000Z",
    });
    const streams = await wecomChatDriver.resolveStreams(
      installed,
      facade,
      {},
      { discover: true },
    );
    assert.deepEqual(streams.map((stream) => stream.thread_id), ["wecom:wr-1"]);
    assert.equal(connectors.getStream("wecom-1", "chat:wr-1")?.label, "工程群");
    const adapter = await wecomChatDriver.bindEgress(
      installed,
      { source: "wecom", target: "wr-1", outbound: [] },
      facade,
      {},
    );
    assert.equal(adapter, egress.get("wecom-1", "chat:wr-1"));
    const receipt = await adapter.send({
      installation_id: "wecom-1",
      content: [{ role: "body", media_type: "text/plain", text: "收到" }],
    });
    assert.equal(
      wecomChatDriver.outboundId(
        { source: "wecom", target: "wr-1", outbound: [] },
        receipt,
      ),
      "wr-1:out:req-1",
    );
    assert.deepEqual(wecomChatDriver.writeBackLabels("同意"), [
      "同意",
      "通过",
      "批准",
      "Approve",
      "approve",
      "Yes",
      "yes",
    ]);
    const probe = await wecomChatDriver.probeCatalog({
      env: { WECOM_BOT_ID: "bot-1", WECOM_BOT_SECRET: "secret-value" },
    });
    assert.equal(probe.services["wecom-bot"].ready, true);
    assert.equal(JSON.stringify(probe).includes("secret-value"), false);
    await host.dispose();
  });

  it("pushes from a remounted directory and opens the long connection", async () => {
    let connected = 0;
    setWeComClientForTests({
      async ensureConnected() {
        connected += 1;
      },
      describeConversation() {
        return undefined;
      },
      async listRecentConversations() {
        throw new Error("remount must not list the directory");
      },
      async listMessages() {
        return [];
      },
      async sendText() {
        return { message_id: "req-1" };
      },
    });
    const { host, connectors, facade } = await mountedHost();
    const installed = {
      ...wecomChatDriver.install({
        id: "wecom-1",
        org_id: "local-owner",
        config: { bot_id: "bot-1", selection: "recent" },
        now: "2026-10-14T00:00:00.000Z",
      }),
      updated_at: "2026-10-14T00:00:00.000Z",
    };
    const tails = [];
    const pushHost = {
      ...facade,
      async push() {
        return undefined;
      },
      async ackedWatermark() {
        return "cursor-1";
      },
      pushPressure: () => "ok",
      livePush: {
        start(input) {
          tails.push(input);
        },
        stop(id) {
          tails.push({ stop: id });
        },
        async nudge() {
          return false;
        },
        has: () => false,
        generation: () => undefined,
      },
    };
    await wecomChatDriver.startInstallation(installed, pushHost);
    assert.equal(tails[0].installationId, "wecom-1");
    assert.equal(tails[0].generation, "2026-10-14T00:00:00.000Z");
    assert.equal(tails[0].pressure(), "ok");
    assert.equal(await tails[0].resumeCursor("chat:wr-1"), "cursor-1");
    for (let attempt = 0; attempt < 20 && connected === 0; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(connected, 1);
    await wecomChatDriver.mountCatalogStreams(
      installed,
      pushHost,
      {},
      [{
        stream_key: "chat:wr-1",
        thread_id: "wecom:wr-1",
        label: "工程群",
        kind: "group",
      }],
    );
    assert.equal(connectors.getStream("wecom-1", "chat:wr-1")?.label, "工程群");
    assert.deepEqual(
      tails[0].listStreams().map((stream) => stream.stream_key),
      ["chat:wr-1"],
    );
    await wecomChatDriver.stopInstallation(installed, pushHost);
    assert.equal(tails.at(-1).stop, "wecom-1");
    const before = tails.length;
    await wecomChatDriver.startInstallation(installed, facade);
    assert.equal(tails.length, before);
    await host.dispose();
  });

  it("lists groups that mentioned the robot and direct chats already received", async () => {
    const root = mkdtempSync(join(tmpdir(), "wecom-options-"));
    setWeComInboxRootForTests(root);
    setWeComClientForTests("bot-pick", {
      async ensureConnected() {
        throw new Error("must not connect");
      },
    });
    setWeComCliSessionsForTests([]);
    try {
      const catalog = wecomChatDriver.installCatalog();
      const field = catalog.fields.find((item) => item.key === "conversation_ids");
      const kinds = catalog.fields.find((item) => item.key === "kinds");
      assert.equal(field.multiple, true);
      assert.equal(field.dynamic_options, true);
      assert.equal(field.allow_custom, true);
      assert.deepEqual(field.options_depends_on, ["bot_id", "kinds"]);
      assert.equal(field.filter_options_by, "kinds");
      assert.equal(field.option_labels_key, "conversation_names");
      assert.deepEqual(kinds.visible_when.values, ["all", "recent", "pick"]);
      acceptWeComFrame("bot-pick", {
        cmd: "aibot_msg_callback",
        body: {
          msgid: "g1",
          aibotid: "bot-pick",
          chatid: "wr-1",
          chattype: "group",
          from: { userid: "user-1" },
          msgtype: "text",
          text: { content: "@bot hi" },
          conversation_title: "工程群",
        },
      });
      acceptWeComFrame("bot-pick", {
        cmd: "aibot_msg_callback",
        body: {
          msgid: "d1",
          aibotid: "bot-pick",
          chattype: "single",
          from: { userid: "user-2" },
          msgtype: "text",
          text: { content: "你好" },
          conversation_title: "小微",
        },
      });
      const page = await wecomChatDriver.listCatalogFieldOptionsPage({
        env: {},
        field: "conversation_ids",
        values: { bot_id: "bot-pick", kinds: ["group", "p2p"] },
        limit: 50,
      });
      assert.deepEqual(page.options.map((item) => item.value), ["user-2", "wr-1"]);
      assert.equal(page.options[0].kind, "p2p");
      assert.equal(page.options[0].title, "小微");
      assert.equal(page.options[0].label.key, "option.conversation.p2p");
      assert.equal(page.options[1].kind, "group");
      assert.equal(page.options[1].title, "工程群");
      assert.equal(page.next_cursor, undefined);
      const groups = await wecomChatDriver.listCatalogFieldOptionsPage({
        env: {},
        field: "conversation_ids",
        values: { bot_id: "bot-pick", kinds: "group" },
        query: "工程",
        limit: 1,
      });
      assert.deepEqual(groups.options.map((item) => item.value), ["wr-1"]);
      const empty = await wecomChatDriver.listCatalogFieldOptionsPage({
        env: {},
        field: "conversation_ids",
        values: {},
        limit: 50,
      });
      assert.deepEqual(empty.options, []);
      const fromEnv = await wecomChatDriver.listCatalogFieldOptions({
        env: { WECOM_BOT_ID: "bot-pick" },
      });
      assert.deepEqual(fromEnv.conversation_ids.map((item) => item.value), ["user-2", "wr-1"]);
    } finally {
      clearWeComInboxForTests();
      setWeComInboxRootForTests(undefined);
      setWeComCliSessionsForTests(undefined);
    }
  });

  it("uses wecom-cli chat names when the callback has none", async () => {
    const root = mkdtempSync(join(tmpdir(), "wecom-cli-names-"));
    setWeComInboxRootForTests(root);
    setWeComCliSessionsForTests([
      { chat_id: "wr-1", chat_name: "产品群", chat_type: "group" },
      { chat_id: "user-9", chat_name: "小微", chat_type: "single" },
    ]);
    try {
      acceptWeComFrame("bot-pick", {
        cmd: "aibot_msg_callback",
        body: {
          msgid: "g1",
          aibotid: "bot-pick",
          chatid: "wr-1",
          chattype: "group",
          from: { userid: "user-1" },
          msgtype: "text",
          text: { content: "@bot hi" },
        },
      });
      const page = await wecomChatDriver.listCatalogFieldOptionsPage({
        env: {},
        field: "conversation_ids",
        values: { bot_id: "bot-pick", kinds: ["group", "p2p"] },
        limit: 50,
      });
      assert.deepEqual(page.options.map((item) => item.value), ["wr-1", "user-9"]);
      assert.equal(page.options[0].title, "产品群");
      assert.equal(page.options[0].label.params.name, "产品群");
      assert.equal(page.options[1].title, "小微");
      assert.equal(page.options[1].kind, "p2p");
      const installed = wecomChatDriver.install({
        id: "wecom-1",
        org_id: "local-owner",
        config: {
          bot_id: "bot-1",
          selection: "pick",
          conversation_ids: ["wr-1"],
          conversation_names: ["测试名字"],
        },
        now: "2026-10-14T00:00:00.000Z",
      });
      const labels = await wecomChatDriver.resolveConversationLabels(
        installed,
        [{ source: "wecom", target: "wr-1", outbound: [] }],
        {},
      );
      assert.equal(labels.get("wecom:wr-1"), "产品群");
    } finally {
      clearWeComInboxForTests();
      setWeComInboxRootForTests(undefined);
      setWeComCliSessionsForTests(undefined);
    }
  });
});

async function mountedHost() {
  const host = await createHost();
  const connectors = new MemoryConnectorRegistry();
  const egress = new MemoryEgressRegistry();
  await host.plugin(definePlugin({
    name: "registries",
    apply(ctx) {
      ctx.provide("connectors", connectors);
      ctx.provide("egress", egress);
    },
  }));
  return {
    host,
    connectors,
    egress,
    facade: {
      get: (name) => host.get(name),
      plugin: (plugin, config) => host.plugin(plugin, config),
      now: () => "2026-10-14T00:00:00.000Z",
      secrets: {
        async read(_type, _id, field) {
          return field === "bot_secret" ? "secret-value" : undefined;
        },
        write() {},
      },
    },
  };
}

function fakeClient(calls = []) {
  return {
    async ensureConnected() {},
    describeConversation() {
      return undefined;
    },
    async listRecentConversations() {
      return [];
    },
    async listMessages() {
      return [];
    },
    async sendText(input) {
      calls.push({
        conversation_id: input.conversation_id,
        chat_mode: input.chat_mode,
        text: input.text,
      });
      return { message_id: "req-1" };
    },
  };
}
