/** Sends alerts to Telegram (if configured) and the console. Never throws. */
export class Notifier {
  constructor({ token, chatId } = {}, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
    this.token = token; this.chatId = chatId; this.fetch = fetchImpl; this.log = log;
  }
  get telegram() { return !!(this.token && this.chatId); }
  async send(text) {
    this.log(`\n🔔 ${text}\n`);
    if (!this.telegram) return false;
    try {
      const res = await this.fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true }),
      });
      return res.ok;
    } catch { return false; }
  }
  /** Send a text file (e.g. the day's CSV) to Telegram. */
  async sendDocument(filename, content, caption = "") {
    if (!this.telegram) return false;
    try {
      const form = new FormData();
      form.append("chat_id", this.chatId);
      if (caption) form.append("caption", caption);
      form.append("document", new Blob([content], { type: "text/csv" }), filename);
      const res = await this.fetch(`https://api.telegram.org/bot${this.token}/sendDocument`, { method: "POST", body: form, signal: AbortSignal.timeout(20000) });
      return res.ok;
    } catch { return false; }
  }
}
