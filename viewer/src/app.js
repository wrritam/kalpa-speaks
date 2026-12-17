const select = document.getElementById("sentence");
const previous = document.getElementById("previous");
const next = document.getElementById("next");
const playAll = document.getElementById("play-all");
const stop = document.getElementById("stop");
const playbackStatus = document.getElementById("playback-status");
const runList = document.getElementById("runs");
const errorBox = document.getElementById("error");
let sentences = [];
let selectedIndex = 0;
let players = [];
let sequence = null;
let sequenceAudio = null;

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

function stopPlayback(message = "Stopped.") {
  sequence?.abort();
  sequence = null;
  sequenceAudio = null;
  for (const audio of players) {
    audio.pause();
    audio.currentTime = 0;
    audio.closest(".run").classList.remove("is-playing");
  }
  playAll.disabled = !players.length;
  stop.disabled = true;
  playbackStatus.textContent = message;
}

// Color JSON strings/keys with DOM text nodes; study text never becomes HTML.
function highlightJson(item) {
  const value = JSON.stringify({ id: item.id, category: item.category, text: item.text }, null, 2);
  const code = document.getElementById("json");
  code.replaceChildren();
  let offset = 0;
  for (const match of value.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?/g)) {
    code.append(document.createTextNode(value.slice(offset, match.index)));
    const span = document.createElement("span");
    span.className = match[2] ? "json-key" : "json-string";
    span.textContent = match[1];
    code.append(span);
    if (match[2]) code.append(document.createTextNode(match[2]));
    offset = match.index + match[0].length;
  }
  code.append(document.createTextNode(value.slice(offset)));
}

function milliseconds(value) {
  return value === null ? "—" : `${Math.round(value).toLocaleString("en-IN")} ms`;
}

function createPlayer(item, run) {
  const card = document.createElement("article");
  card.className = "run";
  card.dataset.run = run.run;
  const heading = document.createElement("div");
  heading.className = "run-heading";
  const title = document.createElement("h3");
  title.textContent = `Run ${run.run}`;
  const badge = document.createElement("span");
  badge.className = `status ${run.status}`;
  badge.textContent = run.status;
  heading.append(title, badge);

  const audio = document.createElement("audio");
  audio.controls = true;
  audio.preload = "metadata";
  audio.src = run.audio;
  audio.setAttribute("aria-label", `${item.id}, Run ${run.run}`);
  const timings = document.createElement("div");
  timings.className = "timings";
  for (const [label, value] of [
    ["TTFA", milliseconds(run.ttfaMs)],
    ["Total", milliseconds(run.totalMs)],
    ["Audio", `${run.audioSeconds.toFixed(2)} s`],
  ]) {
    const field = document.createElement("span");
    field.append(`${label} `);
    const number = document.createElement("strong");
    number.textContent = value;
    field.append(number);
    timings.append(field);
  }
  const failure = document.createElement("p");
  failure.className = "run-error";
  failure.hidden = true;
  card.append(heading, audio, timings, failure);

  audio.addEventListener("play", () => {
    if (!players.includes(audio)) return;
    if (sequence && sequenceAudio !== audio) {
      sequence.abort();
      sequence = null;
      sequenceAudio = null;
      playAll.disabled = false;
    }
    for (const other of players) if (other !== audio) other.pause();
    card.classList.add("is-playing");
    stop.disabled = false;
    playbackStatus.textContent = sequence ? `Playing Run ${run.run} of 3…` : `Playing Run ${run.run}…`;
  });
  audio.addEventListener("pause", () => {
    card.classList.remove("is-playing");
    if (players.includes(audio) && !audio.ended && audio.currentTime > 0 && players.every((p) => p.paused)) {
      playbackStatus.textContent = `Run ${run.run} paused.`;
    }
  });
  audio.addEventListener("ended", () => {
    card.classList.remove("is-playing");
    if (players.includes(audio) && !sequence) {
      playbackStatus.textContent = `Run ${run.run} finished.`;
      stop.disabled = true;
    }
  });
  audio.addEventListener("error", () => {
    failure.hidden = false;
    failure.textContent = `Audio unavailable: ${run.audio}`;
  });
  return { card, audio };
}

function chooseSentence(index) {
  if (index < 0 || index >= sentences.length) return;
  stopPlayback("Ready to listen.");
  // Release old media resources as well as pausing them.
  for (const audio of players) { audio.removeAttribute("src"); audio.load(); }
  players = [];
  runList.replaceChildren();
  showError("");
  selectedIndex = index;
  const item = sentences[index];
  select.value = item.id;
  document.getElementById("position").textContent = `${index + 1} of ${sentences.length}`;
  previous.disabled = index === 0;
  next.disabled = index === sentences.length - 1;
  highlightJson(item);
  for (const run of item.runs) {
    const { card, audio } = createPlayer(item, run);
    players.push(audio);
    runList.append(card);
  }
  playAll.disabled = false;
}

function playToEnd(audio, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      audio.removeEventListener("ended", ended);
      audio.removeEventListener("error", failed);
      signal.removeEventListener("abort", cancelled);
    };
    const ended = () => { cleanup(); resolve(true); };
    const failed = () => { cleanup(); reject(new Error("A recording could not be played. Check that the audio folder is present.")); };
    const cancelled = () => { cleanup(); resolve(false); };
    if (signal.aborted) { resolve(false); return; }
    audio.addEventListener("ended", ended, { once: true });
    audio.addEventListener("error", failed, { once: true });
    signal.addEventListener("abort", cancelled, { once: true });
    audio.currentTime = 0;
    audio.play().catch((error) => { cleanup(); reject(error); });
  });
}

playAll.addEventListener("click", async () => {
  stopPlayback();
  showError("");
  const controller = new AbortController();
  sequence = controller;
  playAll.disabled = true;
  stop.disabled = false;
  try {
    for (const audio of players) {
      if (controller.signal.aborted) return;
      sequenceAudio = audio;
      if (!await playToEnd(audio, controller.signal)) return;
    }
    if (!controller.signal.aborted) {
      playbackStatus.textContent = "All three runs finished.";
      stop.disabled = true;
    }
  } catch (error) {
    if (!controller.signal.aborted) { stopPlayback("Playback stopped."); showError(error.message); }
  } finally {
    if (sequence === controller) { sequence = null; sequenceAudio = null; playAll.disabled = false; }
  }
});

select.addEventListener("change", () => chooseSentence(sentences.findIndex((item) => item.id === select.value)));
previous.addEventListener("click", () => chooseSentence(selectedIndex - 1));
next.addEventListener("click", () => chooseSentence(selectedIndex + 1));
stop.addEventListener("click", () => stopPlayback());
document.addEventListener("keydown", (event) => {
  if (!sentences.length || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest("audio, select, input, textarea, [contenteditable=true]")) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    chooseSentence(selectedIndex + (event.key === "ArrowRight" ? 1 : -1));
  }
});
window.addEventListener("pagehide", () => stopPlayback());

(async () => {
  try {
    // This is a bundled static file, not a synthesis/API request.
    const response = await fetch("./data.json");
    if (!response.ok) throw new Error("Could not load the recorded study.");
    sentences = await response.json();
    if (!Array.isArray(sentences) || sentences.length !== 28 ||
        sentences.some((item) => !Array.isArray(item.runs) || item.runs.length !== 3)) {
      throw new Error("Expected 28 sentences with three recordings each.");
    }
    select.replaceChildren(...sentences.map((item) => new Option(item.id, item.id)));
    select.disabled = false;
    chooseSentence(0);
  } catch (error) {
    playbackStatus.textContent = "Recordings unavailable.";
    showError(`${error.message} Serve viewer/public with a static server so data.json and audio can load.`);
  }
})();
