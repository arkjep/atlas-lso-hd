// Mocked Help Desk writes. Every request is intercepted; nothing reaches a real Help Desk ticket.
import test from "node:test";
import assert from "node:assert/strict";

process.env.LSO_HD_ACCESS_TOKEN = "test-token-value";
process.env.LSO_HD_AGENT_UID = "agent-uid";
process.env.LSO_HD_AGENT_NAME = "Agent";
process.env.LSO_HD_TRPC_URL = "https://hd-api.invalid/trpc";
delete process.env.LSO_HD_REPLY_TO_EMAIL;
delete process.env.LSO_HD_POST_SEND_STATUS;

const { provider } = await import("../dist/index.js");

const conversationId = "6b12cfa59e0958d58d8abfb4";
const ref = { provider: "lso-helpdesk", externalObjectId: conversationId, metadata: { workspaceId: "LST" } };
const task = { id: "t", title: "", description: "", urls: [], status: "open" };
const user = { id: "u", email: "u@example.invalid", name: "U" };

function conversation(messages) {
  return { conversation: { _id: conversationId, status: "open" }, contact: { _id: "contact-1", emails: ["chris@example.invalid"] }, messages };
}

// Simulates Help Desk: records mutations, appends the written message unless told otherwise.
function mockHelpdesk(options = {}) {
  const state = { messages: [{ _id: "m1", type: "EMAIL", text: "Original question" }], calls: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const proc = u.pathname.split("/").pop();
    if (proc === "conversations.getConversation") {
      state.calls.push({ proc });
      if (options.readbackFails && state.calls.some(c => c.proc === "conversations.sendMessage")) return new Response("{}", { status: 500 });
      return Response.json({ result: { data: conversation(state.messages) } });
    }
    if (proc === "conversations.sendMessage") {
      const body = JSON.parse(init.body);
      state.calls.push({ proc, method: init.method, body, auth: init.headers?.authorization });
      if (options.mutateStatus) return new Response(JSON.stringify({ error: "nope" }), { status: options.mutateStatus });
      if (options.mutateThrows) throw new TypeError("fetch failed");
      if (!options.dropWrite) state.messages.push({ _id: "m" + (state.messages.length + 1), type: options.storeAs ?? body.type, text: body.text });
      return Response.json({ result: { data: { ok: true } } });
    }
    throw new Error("unexpected procedure " + proc);
  };
  return state;
}

const sends = state => state.calls.filter(c => c.proc === "conversations.sendMessage");

test("sendReply posts an EMAIL to the contact and verifies it by readback", async () => {
  const state = mockHelpdesk();
  const result = await provider.sendReply({ ref, task, user, message: "Hi Chris, fixed.", recipientEmail: "Chris@Example.invalid" });
  assert.equal(result.status, "verified");
  assert.equal(result.kind, "reply");
  assert.equal(result.recipientEmail, "chris@example.invalid");
  assert.equal(result.messageId, "m2");
  const [call] = sends(state);
  assert.equal(call.method, "POST");
  assert.equal(call.body.type, "EMAIL");
  assert.equal(call.body.email, "chris@example.invalid");
  assert.equal(call.body.conversationId, conversationId);
  assert.equal(call.body.contactId, "contact-1");
  assert.equal(call.body.text, "Hi Chris, fixed.");
  assert.equal(call.body.html, "<p>Hi Chris, fixed.</p>");
  assert.equal("conversationStatus" in call.body, false);
  assert.equal(call.auth, "Bearer test-token-value");
});

test("sendReply refuses a recipient that is not the ticket contact without sending", async () => {
  const state = mockHelpdesk();
  await assert.rejects(provider.sendReply({ ref, task, user, message: "Hi", recipientEmail: "someone@example.invalid" }), /recipient does not match/);
  assert.equal(sends(state).length, 0);
});

test("addInternalNote posts a NOTE with no email address", async () => {
  const state = mockHelpdesk();
  const result = await provider.addInternalNote({ ref, task, user, message: "Internal: verified report." });
  assert.equal(result.status, "verified");
  assert.equal(result.kind, "note");
  assert.equal("recipientEmail" in result, false);
  const [call] = sends(state);
  assert.equal(call.body.type, "NOTE");
  assert.equal("email" in call.body, false);
  assert.equal("conversationStatus" in call.body, false);
});

test("a note stored as a customer email is not reported as verified", async () => {
  mockHelpdesk({ storeAs: "EMAIL" });
  const result = await provider.addInternalNote({ ref, task, user, message: "note text" });
  assert.equal(result.status, "uncertain");
});

test("empty text is rejected before any request", async () => {
  const state = mockHelpdesk();
  await assert.rejects(provider.sendReply({ ref, task, user, message: "   " }), /empty/);
  assert.equal(state.calls.length, 0);
});

test("a definite 4xx rejection throws a clean error", async () => {
  mockHelpdesk({ mutateStatus: 403 });
  await assert.rejects(provider.sendReply({ ref, task, user, message: "Hi" }), /rejected the reply \(403\)/);
});

test("network failure, 5xx, missing readback, and failed readback are uncertain", async () => {
  for (const options of [{ mutateThrows: true }, { mutateStatus: 502 }, { dropWrite: true }, { readbackFails: true }]) {
    mockHelpdesk(options);
    const result = await provider.addInternalNote({ ref, task, user, message: "note" });
    assert.equal(result.status, "uncertain", JSON.stringify(options));
  }
});
