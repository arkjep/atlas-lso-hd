// Mocked Help Desk status changes. Every request is intercepted; nothing reaches a real Help Desk ticket.
import test from "node:test";
import assert from "node:assert/strict";

process.env.LSO_HD_ACCESS_TOKEN = "test-token-value";
process.env.LSO_HD_AGENT_UID = "agent-uid";
process.env.LSO_HD_TRPC_URL = "https://hd-api.invalid/trpc";

const { provider } = await import("../dist/index.js");

const conversationId = "6b12cfa59e0958d58d8abfb4";
const ref = { provider: "lso-helpdesk", externalObjectId: conversationId, metadata: { workspaceId: "LST" } };
const task = { id: "t", title: "", description: "", urls: [], status: "open" };
const user = { id: "u", email: "u@example.invalid", name: "U" };

// Simulates Help Desk status: records mutations and applies the new status unless told otherwise.
function mockHelpdesk(options = {}) {
  const state = { status: options.initial ?? "active", calls: [], updates: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const proc = new URL(String(url)).pathname.split("/").pop();
    if (proc === "conversations.getConversation") {
      state.calls.push({ proc });
      if (options.readbackFails && state.updates > 0) return new Response("{}", { status: 500 });
      return Response.json({ result: { data: { conversation: { _id: conversationId, status: state.status }, contact: { _id: "c1" }, messages: [] } } });
    }
    if (proc === "conversations.updateConversationStatus") {
      const body = JSON.parse(init.body);
      state.updates++;
      state.calls.push({ proc, method: init.method, body });
      if (options.mutateStatus) return new Response(JSON.stringify({ error: "nope" }), { status: options.mutateStatus });
      if (options.mutateThrows) throw new TypeError("fetch failed");
      if (!options.ignoreUpdate) state.status = options.applyAs ?? body.status;
      return Response.json({ result: { data: { ok: true } } });
    }
    throw new Error("unexpected procedure " + proc);
  };
  return state;
}

const updates = state => state.calls.filter(c => c.proc === "conversations.updateConversationStatus");

test("setTicketStatus closes a ticket with the web app's updateConversationStatus contract and verifies by readback", async () => {
  const state = mockHelpdesk();
  const result = await provider.setTicketStatus({ ref, task, user, status: "closed" });
  assert.deepEqual(result, { kind: "status", conversationId, requestedStatus: "closed", previousStatus: "active", status: "verified", observedStatus: "closed", changed: true });
  const [call] = updates(state);
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, { conversationId, workspaceId: "LST", status: "closed" });
});

test("setTicketStatus accepts every status in the Help Desk status menu, case-insensitively", async () => {
  for (const status of ["active", "pending", "closed", "archived"]) {
    const state = mockHelpdesk({ initial: status === "active" ? "closed" : "active" });
    const result = await provider.setTicketStatus({ ref, task, user, status: status.toUpperCase() });
    assert.equal(result.status, "verified", status);
    assert.equal(result.requestedStatus, status);
    assert.equal(updates(state)[0].body.status, status);
  }
});

test("invalid statuses are rejected before any request", async () => {
  for (const status of ["open", "completed", "spam", "deleted", "", 5, undefined]) {
    const state = mockHelpdesk();
    await assert.rejects(provider.setTicketStatus({ ref, task, user, status }), /must be one of: active, pending, closed, archived/);
    assert.equal(state.calls.length, 0, String(status));
  }
});

test("a ticket already in the requested status is verified without an update", async () => {
  const state = mockHelpdesk({ initial: "closed" });
  const result = await provider.setTicketStatus({ ref, task, user, status: "closed" });
  assert.equal(result.status, "verified");
  assert.equal(result.changed, false);
  assert.equal(updates(state).length, 0);
});

test("a definite 4xx rejection throws a clean error", async () => {
  mockHelpdesk({ mutateStatus: 403 });
  await assert.rejects(provider.setTicketStatus({ ref, task, user, status: "closed" }), /rejected the status change \(403\)/);
});

test("network failure, 5xx, unchanged readback, and failed readback are uncertain", async () => {
  for (const options of [{ mutateThrows: true }, { mutateStatus: 502 }, { ignoreUpdate: true }, { applyAs: "pending" }, { readbackFails: true }]) {
    mockHelpdesk(options);
    const result = await provider.setTicketStatus({ ref, task, user, status: "closed" });
    assert.equal(result.status, "uncertain", JSON.stringify(options));
  }
});

test("a 5xx whose readback shows the requested status is verified", async () => {
  const state = mockHelpdesk({ mutateStatus: 502 });
  state.status = "active";
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await original(url, init);
    if (new URL(String(url)).pathname.endsWith("updateConversationStatus")) state.status = "closed";
    return res;
  };
  const result = await provider.setTicketStatus({ ref, task, user, status: "closed" });
  assert.equal(result.status, "verified");
});

test("markComplete still closes the ticket and reports failure when closure is not confirmed", async () => {
  const state = mockHelpdesk();
  const result = await provider.markComplete({ ref, task, user, replyPosted: false });
  assert.equal(result.status, "verified");
  assert.equal(updates(state)[0].body.status, "closed");
  mockHelpdesk({ ignoreUpdate: true });
  await assert.rejects(provider.markComplete({ ref, task, user, replyPosted: false }), /did not confirm the ticket was closed/);
});
