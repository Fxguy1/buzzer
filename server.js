import http from "http";
import fs from "fs";
import path from "path";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const ROSTER_PATH = path.join(PUBLIC_DIR, "roster.json");

/**
 * Settings:
 * - countdownSeconds: 3… "Get ready" countdown
 * - buzzWindowMs: collect buzzes for X ms then compute winner
 * - teamMetric:
 *    - "first"   => team time = first buzz by any member
 *    - "average" => team time = average of all members who buzzed
 */
const settings = {
  countdownSeconds: 3,
  buzzWindowMs: 1200,
  teamMetric: "average"
};

// ---------------- Roster ----------------
function loadRoster() {
  const raw = fs.readFileSync(ROSTER_PATH, "utf8");
  const roster = JSON.parse(raw);
  if (!roster?.teams?.length) throw new Error("Roster missing teams[]");

  const studentToTeam = {};
  const teamNames = {};
  const allNames = new Set();

  for (const t of roster.teams) {
    if (!t.id || !t.name || !Array.isArray(t.students)) {
      throw new Error(`Bad team entry. Need {id,name,students[]}: ${JSON.stringify(t)}`);
    }
    teamNames[t.id] = t.name;

    for (const s of t.students) {
      const name = String(s).trim();
      if (!name) continue;
      if (allNames.has(name)) throw new Error(`Duplicate student name in roster: "${name}"`);
      allNames.add(name);
      studentToTeam[name] = t.id;
    }
  }

  return { roster, studentToTeam, teamNames };
}

let { roster, studentToTeam, teamNames } = loadRoster();

// ---------------- Round state ----------------
function freshRound() {
  return {
    phase: "idle",          // idle | countdown | buzz_window | answering
    countdownEndsAt: null,
    goAt: null,
    buzzWindowEndsAt: null,
    buzzes: [],             // [{ student, teamId, tRelMs }]
    winner: null            // computed winner
  };
}

let round = freshRound();

function nowMs() { return Date.now(); }

function broadcast(wss, obj) {
  const msg = JSON.stringify(obj);
  for (const c of wss.clients) {
    if (c.readyState === 1) c.send(msg);
  }
}

function publicState() {
  return {
    settings,
    roster: {
      teams: roster.teams.map(t => ({ id: t.id, name: t.name, students: t.students }))
    },
    round
  };
}

function computeWinner() {
  if (!round.goAt) return null;
  if (!round.buzzes.length) return null;

  // Best time per student (if they tap twice)
  const bestStudent = new Map(); // student -> ms
  for (const b of round.buzzes) {
    const prev = bestStudent.get(b.student);
    if (prev === undefined || b.tRelMs < prev) bestStudent.set(b.student, b.tRelMs);
  }

  // Group by team
  const teamToTimes = new Map(); // teamId -> [{student, ms}]
  for (const [student, ms] of bestStudent.entries()) {
    const teamId = studentToTeam[student];
    if (!teamId) continue;
    if (!teamToTimes.has(teamId)) teamToTimes.set(teamId, []);
    teamToTimes.get(teamId).push({ student, ms });
  }
  if (teamToTimes.size === 0) return null;

  // Compute team time + choose fastest member within each team
  const teamScores = [];
  for (const [teamId, arr] of teamToTimes.entries()) {
    arr.sort((a, b) => a.ms - b.ms);

    const teamMs =
      settings.teamMetric === "first"
        ? arr[0].ms
        : Math.round(arr.reduce((s, x) => s + x.ms, 0) / arr.length);

    teamScores.push({
      teamId,
      teamName: teamNames[teamId] ?? teamId,
      teamMs,
      fastestMember: arr[0]
    });
  }

  // Fastest team
  teamScores.sort((a, b) => a.teamMs - b.teamMs);
  const bestTeam = teamScores[0];

  // Winner = fastest member of fastest team
  return {
    teamId: bestTeam.teamId,
    teamName: bestTeam.teamName,
    teamMs: bestTeam.teamMs,
    metric: settings.teamMetric,
    student: bestTeam.fastestMember.student,
    studentMs: bestTeam.fastestMember.ms
  };
}

// ---------------- Timers ----------------
let countdownTimer = null;
let windowTimer = null;

function clearTimers() {
  if (countdownTimer) clearTimeout(countdownTimer);
  if (windowTimer) clearTimeout(windowTimer);
  countdownTimer = null;
  windowTimer = null;
}

function startRound(wss) {
  clearTimers();
  round = freshRound();

  round.phase = "countdown";
  round.countdownEndsAt = nowMs() + settings.countdownSeconds * 1000;
  broadcast(wss, { type: "STATE", payload: publicState() });

  countdownTimer = setTimeout(() => {
    round.phase = "buzz_window";
    round.goAt = nowMs();
    round.buzzWindowEndsAt = round.goAt + settings.buzzWindowMs;
    broadcast(wss, { type: "STATE", payload: publicState() });

    windowTimer = setTimeout(() => {
      round.winner = computeWinner();
      round.phase = "answering";
      broadcast(wss, { type: "STATE", payload: publicState() });
      broadcast(wss, { type: "RESULT", payload: round.winner });
    }, settings.buzzWindowMs);
  }, settings.countdownSeconds * 1000);
}

// ---------------- HTTP static server ----------------
const server = http.createServer((req, res) => {
  // Debug: identify which server answered this request
res.setHeader("X-Buzzer-Origin", "render-node");

// Debug endpoint: shows what host/path your server received
if (req.url === "/whoami") {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    host: req.headers.host,
    url: req.url
  }, null, 2));
  return;
}
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  const urlPath = req.url === "/" ? "/index.html" : req.url;
  const filePath = path.join(PUBLIC_DIR, urlPath);

  // directory traversal guard
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = {
      ".html": "text/html",
      ".css": "text/css",
      ".js": "application/javascript",
      ".json": "application/json"
    }[ext] || "application/octet-stream";

    res.writeHead(200, { "Content-Type": mime });
    res.end(data);
  });
});

// ---------------- WebSockets ----------------
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  ws.meta = { role: "unknown", student: null };
  ws.send(JSON.stringify({ type: "STATE", payload: publicState() }));

  ws.on("message", (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString("utf8")); } catch { return; }

    // JOIN
    if (msg.type === "JOIN") {
      const role = msg.payload?.role;

      if (role === "admin") {
        ws.meta.role = "admin";
        ws.send(JSON.stringify({ type: "JOIN_OK", payload: { role: "admin" } }));
        ws.send(JSON.stringify({ type: "STATE", payload: publicState() }));
        return;
      }

      if (role === "player") {
        const student = String(msg.payload?.student || "").trim();
        if (!studentToTeam[student]) {
          ws.send(JSON.stringify({ type: "JOIN_DENIED", payload: { reason: "Name not in roster." } }));
          return;
        }
        ws.meta.role = "player";
        ws.meta.student = student;

        const teamId = studentToTeam[student];
        ws.send(JSON.stringify({
          type: "JOIN_OK",
          payload: { role: "player", student, teamId, teamName: teamNames[teamId] ?? teamId }
        }));
        ws.send(JSON.stringify({ type: "STATE", payload: publicState() }));
        return;
      }

      // display
      ws.meta.role = "display";
      ws.send(JSON.stringify({ type: "JOIN_OK", payload: { role: "display" } }));
      ws.send(JSON.stringify({ type: "STATE", payload: publicState() }));
      return;
    }

    // ADMIN commands
    if (msg.type === "ADMIN" && ws.meta.role === "admin") {
      const cmd = msg.payload?.cmd;

      if (cmd === "START") {
        if (["idle", "answering"].includes(round.phase)) startRound(wss);
        return;
      }

      if (cmd === "RESET") {
        clearTimers();
        round = freshRound();
        broadcast(wss, { type: "STATE", payload: publicState() });
        return;
      }

      if (cmd === "RELOAD_ROSTER") {
        try {
          ({ roster, studentToTeam, teamNames } = loadRoster());
          clearTimers();
          round = freshRound();
          broadcast(wss, { type: "STATE", payload: publicState() });
        } catch (e) {
          ws.send(JSON.stringify({ type: "ERROR", payload: { message: String(e?.message || e) } }));
        }
        return;
      }
      return;
    }

    // PLAYER buzz
    if (msg.type === "BUZZ" && ws.meta.role === "player") {
      if (round.phase !== "buzz_window" || !round.goAt) return;

      const student = ws.meta.student;
      if (!student) return;

      const teamId = studentToTeam[student];
      const tRelMs = nowMs() - round.goAt;

      round.buzzes.push({ student, teamId, tRelMs });

      // optional live preview
      round.winner = computeWinner();
      broadcast(wss, { type: "STATE", payload: publicState() });
      return;
    }
  });
});

server.listen(PORT, () => {
  console.log(`HTTP: http://localhost:${PORT}`);
  console.log(`WS:   ws://localhost:${PORT}/ws`);
});
