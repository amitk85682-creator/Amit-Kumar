import cors from "cors";
import express from "express";
import fs from "node:fs";
import path from "node:path";

interface ChannelRecord {
  id: number;
  channel_link: string;
  channel_title: string;
  batch_mode: "normal" | "batch18";
  publish_mode: "post" | "silent";
  status: "pending" | "processing" | "done" | "paused";
  total_files_forwarded: number;
  last_forwarded_msg_id: number;
}

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const channels: ChannelRecord[] = [
  {
    id: 1,
    channel_link: "@sample_new_releases",
    channel_title: "New Releases Source",
    batch_mode: "normal",
    publish_mode: "post",
    status: "pending",
    total_files_forwarded: 0,
    last_forwarded_msg_id: 0,
  },
  {
    id: 2,
    channel_link: "@sample_archive_dump",
    channel_title: "Archive Movies Source",
    batch_mode: "normal",
    publish_mode: "silent",
    status: "pending",
    total_files_forwarded: 0,
    last_forwarded_msg_id: 0,
  },
];

let nextChannelId = channels.length + 1;

function detectPythonModules(): string[] {
  const candidates = ["t2t_userbot.py", "userbot.py", "db_utils.py", "admin_views.py", "qr_login.py"];
  return candidates.filter((file) => fs.existsSync(path.join(ROOT_DIR, file)));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

app.get("/healthz", (_req, res) => {
  res.json({
    ok: true,
    service: "flimfybox-userbot",
    pythonModules: detectPythonModules(),
  });
});

app.get("/api/channels", (_req, res) => {
  res.json({ channels });
});

app.post("/api/channels", (req, res) => {
  const rawLink = String(req.body?.channel_link || "").trim();
  if (!rawLink) {
    res.status(400).json({ error: "channel_link is required" });
    return;
  }
  const batchMode = String(req.body?.batch_mode || "normal").trim().toLowerCase() === "batch18" ? "batch18" : "normal";
  const publishMode = String(req.body?.publish_mode || "silent").trim().toLowerCase() === "post" ? "post" : "silent";
  const title = String(req.body?.channel_title || rawLink).trim();

  const record: ChannelRecord = {
    id: nextChannelId++,
    channel_link: rawLink,
    channel_title: title,
    batch_mode: batchMode,
    publish_mode: publishMode,
    status: "pending",
    total_files_forwarded: 0,
    last_forwarded_msg_id: 0,
  };
  channels.push(record);
  res.status(201).json({ channel: record });
});

app.patch("/api/channels/:id", (req, res) => {
  const id = Number(req.params.id);
  const found = channels.find((item) => item.id === id);
  if (!found) {
    res.status(404).json({ error: "Channel not found" });
    return;
  }
  if (req.body?.batch_mode === "normal" || req.body?.batch_mode === "batch18") {
    found.batch_mode = req.body.batch_mode;
  }
  if (req.body?.publish_mode === "post" || req.body?.publish_mode === "silent") {
    found.publish_mode = req.body.publish_mode;
  }
  if (
    req.body?.status === "pending" ||
    req.body?.status === "processing" ||
    req.body?.status === "done" ||
    req.body?.status === "paused"
  ) {
    found.status = req.body.status;
  }
  res.json({ channel: found });
});

app.get("/", (_req, res) => {
  const modules = detectPythonModules();
  const rowsHtml = channels
    .map(
      (ch) => `
      <tr>
        <td>#${ch.id}</td>
        <td><strong>${escapeHtml(ch.channel_title)}</strong><div class="sub">${escapeHtml(ch.channel_link)}</div></td>
        <td>${escapeHtml(ch.batch_mode)}</td>
        <td>${escapeHtml(ch.publish_mode)}</td>
        <td>${escapeHtml(ch.status)}</td>
        <td>${ch.total_files_forwarded}</td>
      </tr>`
    )
    .join("");

  res.type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FlimfyBox UserBot</title>
  <meta name="description" content="Telegram Userbot channel forwarder and operations dashboard for FlimfyBox." />
  <meta property="og:title" content="FlimfyBox UserBot" />
  <meta property="og:description" content="Telegram Userbot channel forwarder and operations dashboard for FlimfyBox." />
  <style>
    :root { color-scheme: dark; }
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #0b0e14; color: #e6edf3; }
    main { max-width: 920px; margin: 0 auto; padding: 32px 20px; }
    h1 { margin: 0 0 8px; font-size: 26px; }
    p { color: #9aa7b8; line-height: 1.5; }
    .card { background: #131924; border: 1px solid #243044; border-radius: 12px; padding: 20px; margin-top: 20px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #243044; font-size: 14px; }
    th { color: #9aa7b8; font-weight: 600; }
    .sub { color: #8090a6; font-size: 12px; }
    form { display: grid; grid-template-columns: 2fr 1fr 1fr auto; gap: 10px; margin-top: 14px; }
    input, select, button { padding: 9px 12px; border-radius: 8px; border: 1px solid #2d3c54; background: #0e141e; color: #e6edf3; font-size: 14px; }
    button { background: #2563eb; border-color: #2563eb; cursor: pointer; font-weight: 600; }
    code { background: #1c2536; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
    @media (max-width: 640px) { form { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <main>
    <h1>FlimfyBox UserBot</h1>
    <p>Preview console for managing source channels and routing modes alongside the Python Telethon workers (<code>${escapeHtml(modules.join(", ") || "none detected")}</code>).</p>

    <section class="card">
      <h2 style="margin:0 0 8px;font-size:18px;">Source Channels</h2>
      <form id="add-form">
        <input name="channel_link" placeholder="@channel_username or t.me/link" required />
        <select name="batch_mode">
          <option value="normal">normal</option>
          <option value="batch18">batch18</option>
        </select>
        <select name="publish_mode">
          <option value="post">post</option>
          <option value="silent" selected>silent</option>
        </select>
        <button type="submit">Add Channel</button>
      </form>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Source Channel</th>
            <th>Mode</th>
            <th>Publish</th>
            <th>Status</th>
            <th>Forwarded</th>
          </tr>
        </thead>
        <tbody id="channel-rows">${rowsHtml}</tbody>
      </table>
    </section>
  </main>
  <script>
    const form = document.getElementById('add-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const res = await fetch('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel_link: fd.get('channel_link'),
          batch_mode: fd.get('batch_mode'),
          publish_mode: fd.get('publish_mode')
        })
      });
      if (res.ok) window.location.reload();
    });
  </script>
</body>
</html>`);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`FlimfyBox UserBot preview server listening on http://0.0.0.0:${PORT}`);
});
