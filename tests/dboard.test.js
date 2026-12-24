import test from "node:test";
import assert from "node:assert/strict";
import dboard from "../src/plugins/utility/dboard.js";

test("dboard sends the current dashboard URL to the bot self-chat", async () => {
  const previous = process.env.OMNIBOT_DASHBOARD_URL;
  process.env.OMNIBOT_DASHBOARD_URL = "https://example.trycloudflare.com/";
  const sent = [];
  const replies = [];
  try {
    await dboard.execute({
      args: [], isOwner: true,
      sock: { user: { id: "123456789:4@s.whatsapp.net" }, sendMessage: async (jid, message) => { sent.push({ jid, message }); } },
      reply: async message => { replies.push(message); }
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, "123456789@s.whatsapp.net");
    assert.match(sent[0].message.text, /https:\/\/example\.trycloudflare\.com\//);
    assert.match(replies[0], /Message Yourself/);
  } finally {
    if (previous === undefined) delete process.env.OMNIBOT_DASHBOARD_URL;
    else process.env.OMNIBOT_DASHBOARD_URL = previous;
  }
});

test("dboard refuses non-owner requests", async () => {
  const sent = []; let replyText = "";
  await dboard.execute({ args: [], isOwner: false, sock: { user: { id: "123456789@s.whatsapp.net" }, sendMessage: async (...args) => sent.push(args) }, reply: async message => { replyText = message; } });
  assert.equal(sent.length, 0);
  assert.match(replyText, /Only the bot owner/);
});

test("dboard reports when no dashboard URL is configured", async () => {
  const previous = process.env.OMNIBOT_DASHBOARD_URL;
  delete process.env.OMNIBOT_DASHBOARD_URL;
  const sent = []; let replyText = "";
  try {
    await dboard.execute({ args: [], isOwner: true, sock: { user: { id: "123456789@s.whatsapp.net" }, sendMessage: async (...args) => sent.push(args) }, reply: async message => { replyText = message; } });
    assert.equal(sent.length, 0);
    assert.match(replyText, /not available in this run/);
  } finally { if (previous !== undefined) process.env.OMNIBOT_DASHBOARD_URL = previous; }
});