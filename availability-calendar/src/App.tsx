import { useEffect, useMemo, useRef, useState } from "react";
import Calendar from "react-calendar";
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  type QueryDocumentSnapshot,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import "react-calendar/dist/Calendar.css";
import { db, isFirebaseConfigured } from "./firebase";
import "./App.css";

type Availability = Record<string, boolean>;

type EventRecord = {
  name: string;
};

type ParticipantRecord = {
  id: string;
  name: string;
  nameKey?: string;
  passwordHash?: string;
  color?: string;
  availability: Availability;
};

const LAST_EVENT_KEY = "availability-last-event";
const PARTICIPANT_BY_EVENT_KEY = "availability-participant-by-event";

function getEventCodeFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  return normalizeCode(params.get("event") ?? "");
}

function syncEventCodeToUrl(eventCode: string) {
  const url = new URL(window.location.href);
  if (eventCode) {
    url.searchParams.set("event", eventCode);
  } else {
    url.searchParams.delete("event");
  }
  window.history.replaceState({}, "", url.toString());
}

function dateToKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function keyToDateLabel(key: string): string {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function keyToDate(key: string): Date {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function rangeLabel(startKey: string, endKey: string): string {
  if (startKey === endKey) return keyToDateLabel(startKey);
  return `${keyToDateLabel(startKey)} - ${keyToDateLabel(endKey)}`;
}

function createId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function generateEventCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";

  for (let i = 0; i < 6; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }

  return code;
}

function loadParticipantMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PARTICIPANT_BY_EVENT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function saveParticipant(eventCode: string, participantId: string) {
  const next = loadParticipantMap();
  next[eventCode] = participantId;
  localStorage.setItem(PARTICIPANT_BY_EVENT_KEY, JSON.stringify(next));
}

function normalizeCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function randomColor(): string {
  const palette = [
    "#ef4444",
    "#f97316",
    "#eab308",
    "#22c55e",
    "#14b8a6",
    "#3b82f6",
    "#6366f1",
    "#a855f7",
    "#ec4899",
  ];
  return palette[Math.floor(Math.random() * palette.length)];
}

function stableColorForId(id: string): string {
  const palette = [
    "#ef4444",
    "#f97316",
    "#eab308",
    "#22c55e",
    "#14b8a6",
    "#3b82f6",
    "#6366f1",
    "#a855f7",
    "#ec4899",
  ];
  let hash = 0;

  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }

  return palette[hash % palette.length];
}

async function hashPassword(password: string): Promise<string> {
  if (!password) return "";

  const encoded = new TextEncoder().encode(password);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

function App() {
  const [entryMode, setEntryMode] = useState<"none" | "create" | "join">("none");
  const [eventCodeInput, setEventCodeInput] = useState("");
  const [eventNameInput, setEventNameInput] = useState("Dinner Planning");
  const [participantNameInput, setParticipantNameInput] = useState("");
  const [participantPasswordInput, setParticipantPasswordInput] = useState("");
  const [participantColorInput, setParticipantColorInput] = useState(randomColor());
  const [activeEventCode, setActiveEventCode] = useState(() => {
    const fromUrl = getEventCodeFromUrl();
    if (fromUrl) return fromUrl;
    const raw = localStorage.getItem(LAST_EVENT_KEY);
    return raw ? normalizeCode(raw) : "";
  });
  const [shareStatus, setShareStatus] = useState("");
  const [activeParticipantId, setActiveParticipantId] = useState("");
  const [event, setEvent] = useState<EventRecord | null>(null);
  const [participants, setParticipants] = useState<ParticipantRecord[]>([]);
  const [calendarMonth, setCalendarMonth] = useState<Date>(new Date());
  const [minConsecutiveDays, setMinConsecutiveDays] = useState(1);
  const [minPeopleRequired, setMinPeopleRequired] = useState(1);
  const [hasChangedMinPeopleRequired, setHasChangedMinPeopleRequired] = useState(false);
  const [selectionMode, setSelectionMode] = useState<"day" | "week" | "month">("day");
  const [status, setStatus] = useState("Ready");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const isDraggingRef = useRef(false);
  const dragValueRef = useRef<boolean | null>(null);
  const activeAvailabilityRef = useRef<Availability>({});

  const activeParticipant =
    participants.find((participant) => participant.id === activeParticipantId) ??
    null;
  const activeAvailability = useMemo(
    () => activeParticipant?.availability ?? {},
    [activeParticipant],
  );
  const activeParticipantColor = activeParticipant?.color ?? participantColorInput;

  const availabilityByDate = useMemo(() => {
    const map = new Map<string, ParticipantRecord[]>();

    for (const participant of participants) {
      for (const dateKey of Object.keys(participant.availability)) {
        const existing = map.get(dateKey);
        if (existing) {
          existing.push(participant);
        } else {
          map.set(dateKey, [participant]);
        }
      }
    }

    return map;
  }, [participants]);

  const commonDateKeys = useMemo(() => {
    const participantsWithAvailability = participants.filter(
      (participant) => Object.keys(participant.availability).length > 0,
    );

    if (participantsWithAvailability.length === 0) return [] as string[];

    const [first, ...others] = participantsWithAvailability;
    const intersection = Object.keys(first.availability).filter((key) =>
      others.every((participant) => Boolean(participant.availability[key])),
    );

    return intersection.sort();
  }, [participants]);
  const participantsWithAvailabilityCount = useMemo(
    () => participants.filter((participant) => Object.keys(participant.availability).length > 0).length,
    [participants],
  );

  const effectiveMinPeople = Math.min(
    Math.max(1, minPeopleRequired),
    Math.max(1, participants.length),
  );

  const matchingRanges = useMemo(() => {
    const qualifyingKeys = Array.from(availabilityByDate.entries())
      .filter(([, availableParticipants]) => availableParticipants.length >= effectiveMinPeople)
      .map(([key]) => key)
      .sort();

    if (qualifyingKeys.length === 0) return [] as Array<{ startKey: string; endKey: string; length: number }>;

    const ranges: Array<{ startKey: string; endKey: string; length: number }> = [];
    let startKey = qualifyingKeys[0];
    let previousKey = qualifyingKeys[0];
    let length = 1;

    for (let i = 1; i < qualifyingKeys.length; i += 1) {
      const nextExpected = keyToDate(previousKey);
      nextExpected.setDate(nextExpected.getDate() + 1);

      if (dateToKey(nextExpected) === qualifyingKeys[i]) {
        previousKey = qualifyingKeys[i];
        length += 1;
        continue;
      }

      if (length >= minConsecutiveDays) {
        ranges.push({ startKey, endKey: previousKey, length });
      }

      startKey = qualifyingKeys[i];
      previousKey = qualifyingKeys[i];
      length = 1;
    }

    if (length >= minConsecutiveDays) {
      ranges.push({ startKey, endKey: previousKey, length });
    }

    return ranges;
  }, [availabilityByDate, effectiveMinPeople, minConsecutiveDays]);
  const matchingRangeDateSet = useMemo(() => {
    const set = new Set<string>();

    for (const range of matchingRanges) {
      const cursor = keyToDate(range.startKey);
      const end = keyToDate(range.endKey);

      while (cursor <= end) {
        set.add(dateToKey(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
    }

    return set;
  }, [matchingRanges]);
  async function createEvent() {
    if (!db) return;

    const name = eventNameInput.trim();
    if (!name) {
      setError("Event name is required.");
      return;
    }

    setBusy(true);
    setError("");
    setStatus("Creating event...");

    try {
      let createdCode = "";

      for (let attempts = 0; attempts < 5; attempts += 1) {
        const candidate = generateEventCode();
        const eventRef = doc(db, "events", candidate);

        const created = await runTransaction(db, async (transaction) => {
          const existing = await transaction.get(eventRef);
          if (existing.exists()) return false;

          transaction.set(eventRef, {
            name,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          return true;
        });

        if (created) {
          createdCode = candidate;
          break;
        }
      }

      if (!createdCode) {
        throw new Error("Unable to create a unique event code. Try again.");
      }

      setActiveEventCode(createdCode);
      setActiveParticipantId("");
      setEventCodeInput(createdCode);
      setEntryMode("none");
      setStatus(`Event created: ${createdCode}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create event.");
    } finally {
      setBusy(false);
    }
  }

  async function joinEvent() {
    if (!db) return;

    const code = normalizeCode(eventCodeInput);
    if (!code) {
      setError("Enter an event code.");
      return;
    }

    setBusy(true);
    setError("");

    try {
      const snapshot = await getDoc(doc(db, "events", code));
      if (!snapshot.exists()) {
        setError("Event not found. Check the code.");
        return;
      }

      localStorage.setItem(LAST_EVENT_KEY, code);
      setActiveEventCode(code);
      setActiveParticipantId("");
      setEventCodeInput(code);
      setEntryMode("none");
      setStatus(`Event loaded: ${code}. Log in to edit availability.`);
    } catch {
      setError("Could not join event right now.");
    } finally {
      setBusy(false);
    }
  }

  async function loginParticipantForEvent(eventCode: string): Promise<void> {
    if (!db) return;
    const participantName = participantNameInput.trim();
    const participantNameKey = normalizeName(participantName);
    if (!participantName) {
      setError("Your name is required.");
      return;
    }

    try {
      const passwordHash = await hashPassword(participantPasswordInput);
      const participantsRef = collection(db, "events", eventCode, "participants");
      const nameKeySnapshot = await getDocs(
        query(participantsRef, where("nameKey", "==", participantNameKey)),
      );
      let existingDoc: QueryDocumentSnapshot | undefined = nameKeySnapshot.docs[0];

      if (!existingDoc) {
        const legacySnapshot = await getDocs(participantsRef);
        existingDoc = legacySnapshot.docs.find((participantDoc) => {
          const data = participantDoc.data() as Partial<ParticipantRecord>;
          return normalizeName(data.name ?? "") === participantNameKey;
        });
      }

      if (existingDoc) {
        const data = existingDoc.data() as Partial<ParticipantRecord>;
        const existingId = existingDoc.id;
        const storedPasswordHash =
          typeof data.passwordHash === "string" ? data.passwordHash : "";

        if (storedPasswordHash && storedPasswordHash !== passwordHash) {
          setError("Incorrect password for this name.");
          return;
        }

        if (!existingId) {
          setError("Unable to log in with this participant.");
          return;
        }

        const selectedColor =
          typeof data.color === "string" && data.color ? data.color : randomColor();
        const payload: Record<string, unknown> = {};
        if (data.color !== selectedColor) {
          payload.color = selectedColor;
          payload.updatedAt = serverTimestamp();
        }
        if (Object.keys(payload).length > 0) {
          await updateDoc(doc(db, "events", eventCode, "participants", existingId), payload);
        }

        saveParticipant(eventCode, existingId);
        setActiveParticipantId(existingId);
        setParticipantPasswordInput("");
        setParticipantColorInput(selectedColor);
        setStatus(`Logged in as ${data.name ?? participantName}.`);
        return;
      }

      const participantId = createId();
      const selectedColor = randomColor();
      await setDoc(doc(db, "events", eventCode, "participants", participantId), {
        name: participantName,
        nameKey: participantNameKey,
        passwordHash,
        color: selectedColor,
        availability: {},
        updatedAt: serverTimestamp(),
      });

      saveParticipant(eventCode, participantId);
      setActiveParticipantId(participantId);
      setParticipantPasswordInput("");
      setParticipantColorInput(selectedColor);
      setStatus(`Joined as ${participantName}.`);
    } catch {
      setError("Could not log in right now.");
    }
  }

  async function loginAsParticipant() {
    if (!activeEventCode) return;
    setBusy(true);
    setError("");

    try {
      await loginParticipantForEvent(activeEventCode);
    } finally {
      setBusy(false);
    }
  }

  async function updateMyColor(nextColor: string) {
    if (!db || !activeEventCode || !activeParticipantId) return;

    setParticipantColorInput(nextColor);
    setParticipants((prev) =>
      prev.map((participant) =>
        participant.id === activeParticipantId
          ? {
              ...participant,
              color: nextColor,
            }
          : participant,
      ),
    );

    try {
      await updateDoc(doc(db, "events", activeEventCode, "participants", activeParticipantId), {
        color: nextColor,
        updatedAt: serverTimestamp(),
      });
    } catch {
      setError("Could not update your color.");
    }
  }

  async function removeParticipant(participant: ParticipantRecord) {
    if (!db || !activeEventCode) return;
    if (participant.id === activeParticipantId) return;

    const confirmed = window.confirm(
      `Remove ${participant.name} from this event? This cannot be undone.`,
    );
    if (!confirmed) return;

    setBusy(true);
    setError("");

    try {
      await deleteDoc(doc(db, "events", activeEventCode, "participants", participant.id));
      setStatus(`${participant.name} was removed.`);
    } catch {
      setError("Could not remove participant.");
    } finally {
      setBusy(false);
    }
  }

  async function copyShareLink() {
    if (!activeEventCode) return;

    const url = new URL(window.location.href);
    url.searchParams.set("event", activeEventCode);

    try {
      await navigator.clipboard.writeText(url.toString());
      setShareStatus("Share link copied.");
    } catch {
      setShareStatus(`Share this URL: ${url.toString()}`);
    }
  }

  function patchAvailability(keys: string[], value: boolean) {
    if (!db || !activeEventCode || !activeParticipantId || keys.length === 0) return;

    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };

    for (const key of keys) {
      payload[`availability.${key}`] = value ? true : deleteField();
    }

    updateDoc(
      doc(db, "events", activeEventCode, "participants", activeParticipantId),
      payload,
    ).catch(() => {
      setError("Could not save availability. Please retry.");
    });
  }

  function applyAvailability(keys: string[], value: boolean) {
    if (!activeParticipantId || keys.length === 0) return;

    const current = activeAvailabilityRef.current;
    const next = { ...current };
    const changedKeys: string[] = [];

    for (const key of keys) {
      if (Boolean(next[key]) === value) continue;

      changedKeys.push(key);
      if (value) {
        next[key] = true;
      } else {
        delete next[key];
      }
    }

    if (changedKeys.length === 0) return;

    activeAvailabilityRef.current = next;
    setParticipants((prev) =>
      prev.map((participant) =>
        participant.id === activeParticipantId
          ? {
              ...participant,
              availability: next,
            }
          : participant,
      ),
    );

    patchAvailability(changedKeys, value);
  }

  function setDateAvailability(date: Date, value: boolean) {
    applyAvailability([dateToKey(date)], value);
  }

  function setDatesAvailability(dates: Date[], value: boolean) {
    applyAvailability(dates.map(dateToKey), value);
  }

  function areAllDatesSelected(dates: Date[]) {
    return dates.every((date) => Boolean(activeAvailability[dateToKey(date)]));
  }

  function getWeekDates(date: Date) {
    const start = new Date(date);
    start.setDate(date.getDate() - date.getDay());

    const dates: Date[] = [];
    for (let i = 0; i < 7; i += 1) {
      const next = new Date(start);
      next.setDate(start.getDate() + i);
      dates.push(next);
    }

    return dates;
  }

  function getMonthDates(date: Date) {
    const year = date.getFullYear();
    const month = date.getMonth();
    const days = new Date(year, month + 1, 0).getDate();

    const dates: Date[] = [];
    for (let i = 1; i <= days; i += 1) {
      dates.push(new Date(year, month, i));
    }

    return dates;
  }

  function startDrag(date: Date) {
    if (selectionMode === "week") {
      const dates = getWeekDates(date);
      setDatesAvailability(dates, !areAllDatesSelected(dates));
      return;
    }

    if (selectionMode === "month") {
      const dates = getMonthDates(date);
      setDatesAvailability(dates, !areAllDatesSelected(dates));
      return;
    }

    const key = dateToKey(date);
    const nextValue = !activeAvailability[key];

    isDraggingRef.current = true;
    dragValueRef.current = nextValue;
    setDateAvailability(date, nextValue);
  }

  function tileClassName({ date, view }: { date: Date; view: string }) {
    if (view !== "month") return undefined;

    const key = dateToKey(date);
    const classes: string[] = [];

    if (matchingRangeDateSet.has(key)) classes.push("common-date");

    return classes.length > 0 ? classes.join(" ") : undefined;
  }

  function getDateSummary(key: string): string {
    const available = availabilityByDate.get(key) ?? [];
    if (available.length === 0) {
      return "No one marked available";
    }
    if (available.length === 1) {
      return `1 person available: ${available[0].name}`;
    }
    return `${available.length} people available: ${available
      .map((participant) => participant.name)
      .join(", ")}`;
  }

  useEffect(() => {
    activeAvailabilityRef.current = activeAvailability;
  }, [activeAvailability]);

  useEffect(() => {
    const maxPeople = Math.max(1, participants.length);

    setMinPeopleRequired((current) => {
      if (!hasChangedMinPeopleRequired) return maxPeople;
      return Math.min(Math.max(current, 1), maxPeople);
    });
  }, [hasChangedMinPeopleRequired, participants.length]);

  useEffect(() => {
    if (!activeEventCode) {
      localStorage.removeItem(LAST_EVENT_KEY);
      syncEventCodeToUrl("");
      return;
    }

    localStorage.setItem(LAST_EVENT_KEY, activeEventCode);
    syncEventCodeToUrl(activeEventCode);
  }, [activeEventCode]);

  useEffect(() => {
    if (!shareStatus) return;

    const timeout = window.setTimeout(() => setShareStatus(""), 2500);
    return () => window.clearTimeout(timeout);
  }, [shareStatus]);

  useEffect(() => {
    function stopDrag() {
      isDraggingRef.current = false;
      dragValueRef.current = null;
    }

    window.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);

    return () => {
      window.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
    };
  }, []);

  useEffect(() => {
    if (!db || !activeEventCode) {
      setEvent(null);
      setParticipants([]);
      return undefined;
    }

    const eventRef = doc(db, "events", activeEventCode);
    const participantsRef = collection(db, "events", activeEventCode, "participants");

    const unsubscribeEvent = onSnapshot(eventRef, (snapshot) => {
      if (!snapshot.exists()) {
        setEvent(null);
        setParticipants([]);
        setError("This event was removed.");
        return;
      }

      const data = snapshot.data() as EventRecord;
      setEvent({
        name: data?.name ?? "Untitled Event",
      });
    });

    const unsubscribeParticipants = onSnapshot(participantsRef, (snapshot) => {
      const next = snapshot.docs.map((participantDoc) => {
        const data = participantDoc.data() as Partial<ParticipantRecord>;

        return {
          id: participantDoc.id,
          name: data.name ?? "Participant",
          nameKey: data.nameKey,
          passwordHash: data.passwordHash,
          color:
            typeof data.color === "string" && data.color
              ? data.color
              : stableColorForId(participantDoc.id),
          availability:
            data.availability && typeof data.availability === "object"
              ? (data.availability as Availability)
              : {},
        };
      });

      setParticipants(next);
    });

    return () => {
      unsubscribeEvent();
      unsubscribeParticipants();
    };
  }, [activeEventCode]);

  useEffect(() => {
    if (!activeEventCode || participants.length === 0) return;
    if (activeParticipantId && participants.some((participant) => participant.id === activeParticipantId)) return;

    setActiveParticipantId("");
  }, [activeEventCode, activeParticipantId, participants]);

  if (!isFirebaseConfigured || !db) {
    return (
      <div className="app-shell">
        <h1 className="app-title">Availability Calendar</h1>
        <p className="app-status">Firebase config is missing.</p>
        <p className="app-status">
          Add `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`,
          `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`,
          `VITE_FIREBASE_MESSAGING_SENDER_ID`, and `VITE_FIREBASE_APP_ID`.
        </p>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <h1 className="app-title">Availability Calendar</h1>

      {error ? <p className="app-error">{error}</p> : null}
      <p className="app-status">{status}</p>

      {!activeEventCode ? (
        <div className="app-panel">
          {entryMode === "none" ? (
            <div className="row-wrap">
              <button onClick={() => setEntryMode("create")}>Create Event</button>
              <button onClick={() => setEntryMode("join")}>Join Event</button>
            </div>
          ) : null}

          {entryMode === "create" ? (
            <div className="row-wrap">
              <input
                value={eventNameInput}
                onChange={(eventChange) => setEventNameInput(eventChange.target.value)}
                placeholder="Event name"
              />
              <button disabled={busy} onClick={createEvent}>
                Create
              </button>
              <button disabled={busy} onClick={() => setEntryMode("none")}>
                Cancel
              </button>
            </div>
          ) : null}

          {entryMode === "join" ? (
            <div className="row-wrap">
              <input
                value={eventCodeInput}
                onChange={(eventChange) =>
                  setEventCodeInput(normalizeCode(eventChange.target.value))
                }
                placeholder="Enter event code"
                maxLength={8}
              />
              <button disabled={busy} onClick={joinEvent}>
                Join
              </button>
              <button disabled={busy} onClick={() => setEntryMode("none")}>
                Cancel
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {activeEventCode && !event ? <p>Loading event...</p> : null}

      {activeEventCode && event ? (
        <div className="app-panel">
          <p className="event-line">
            Event: <strong>{event.name}</strong> ({activeEventCode})
          </p>

          <div className="row-wrap">
            <button onClick={copyShareLink}>Copy Share Link</button>
            {activeParticipant ? (
              <button
                onClick={() => {
                  setActiveParticipantId("");
                  setParticipantPasswordInput("");
                  setStatus("Logged out. Log in to edit availability.");
                }}
              >
                Log Out
              </button>
            ) : null}
            <button
              onClick={() => {
                setActiveEventCode("");
                setActiveParticipantId("");
                setEventCodeInput("");
                setParticipantPasswordInput("");
                setError("");
                setStatus("Ready");
              }}
            >
              Leave Event
            </button>
            {shareStatus ? <span className="inline-note">{shareStatus}</span> : null}
          </div>

          <p className="event-line">
            Logged in as: {activeParticipant?.name ?? "Not logged in"} | Participants:{" "}
            {participants.length} | Common dates: {commonDateKeys.length}
          </p>

          {!activeParticipant ? (
            <div className="row-wrap auth-row">
              <input
                value={participantNameInput}
                onChange={(eventChange) => setParticipantNameInput(eventChange.target.value)}
                placeholder="Your unique name"
              />
              <input
                type="password"
                value={participantPasswordInput}
                onChange={(eventChange) =>
                  setParticipantPasswordInput(eventChange.target.value)
                }
                placeholder="Password (optional)"
              />
              <button disabled={busy} onClick={loginAsParticipant}>
                Log In
              </button>
            </div>
          ) : null}

          {activeParticipant ? (
            <div className="row-wrap">
              <label className="inline-label">
                Your color
                <input
                  type="color"
                  value={activeParticipantColor}
                  onChange={(eventChange) => updateMyColor(eventChange.target.value)}
                />
              </label>
            </div>
          ) : null}

          <div className="row-wrap quick-actions">
            <span className="inline-label">Click mode</span>
            <div className="mode-switch" role="group" aria-label="Click mode">
              <button
                type="button"
                disabled={!activeParticipant}
                className={selectionMode === "day" ? "mode-btn active" : "mode-btn"}
                onClick={() => setSelectionMode("day")}
              >
                Days
              </button>
              <button
                type="button"
                disabled={!activeParticipant}
                className={selectionMode === "week" ? "mode-btn active" : "mode-btn"}
                onClick={() => setSelectionMode("week")}
              >
                Weeks
              </button>
              <button
                type="button"
                disabled={!activeParticipant}
                className={selectionMode === "month" ? "mode-btn active" : "mode-btn"}
                onClick={() => setSelectionMode("month")}
              >
                Months
              </button>
            </div>
          </div>

          <Calendar
            value={null}
            calendarType="gregory"
            activeStartDate={calendarMonth}
            onActiveStartDateChange={({ activeStartDate }) => {
              if (activeStartDate) setCalendarMonth(activeStartDate);
            }}
            tileClassName={tileClassName}
            tileContent={({ date, view }) => {
              if (view === "year") {
                const year = date.getFullYear();
                const month = date.getMonth();
                const firstWeekday = new Date(year, month, 1).getDay();
                const daysInMonth = new Date(year, month + 1, 0).getDate();
                const cells = Array.from({ length: 42 }, (_, index) => {
                  const dayNumber = index - firstWeekday + 1;
                  if (dayNumber < 1 || dayNumber > daysInMonth) {
                    return { key: `empty-${index}`, type: "empty" as const };
                  }

                  const key = `${year}-${String(month + 1).padStart(2, "0")}-${String(
                    dayNumber,
                  ).padStart(2, "0")}`;
                  const hasMine = Boolean(activeAvailability[key]);
                  const hasMatch = matchingRangeDateSet.has(key);

                  return {
                    key,
                    type: hasMine && hasMatch ? ("both" as const) : hasMatch ? ("match" as const) : hasMine ? ("mine" as const) : ("none" as const),
                  };
                });

                return (
                  <div className="month-mini-grid">
                    {cells.map((cell) => (
                      <span
                        key={cell.key}
                        className={`mini-cell mini-${cell.type}`}
                        style={
                          cell.type === "mine" || cell.type === "both"
                            ? {
                                backgroundColor:
                                  cell.type === "both"
                                    ? `${activeParticipantColor}cc`
                                    : `${activeParticipantColor}66`,
                              }
                            : undefined
                        }
                      />
                    ))}
                  </div>
                );
              }

              if (view !== "month") return null;

              const key = dateToKey(date);
              const available = availabilityByDate.get(key) ?? [];
              const visibleDots = available.slice(0, 3);
              const hiddenCount = available.length - visibleDots.length;
              const isMineSelected = Boolean(activeAvailability[key]);

              return (
                <>
                  <div className="tile-dots">
                    {visibleDots.map((participant) => (
                      <span
                        key={`${key}-${participant.id}`}
                        className="tile-dot"
                        style={{ backgroundColor: participant.color ?? "#6b7280" }}
                      />
                    ))}
                    {hiddenCount > 0 ? (
                      <span className="tile-dot-count">+{hiddenCount}</span>
                    ) : null}
                  </div>
                  <div
                    className="tile-hit-area"
                    title={getDateSummary(key)}
                    onMouseEnter={() => {
                      if (isDraggingRef.current && dragValueRef.current !== null) {
                        setDateAvailability(date, dragValueRef.current);
                      }
                    }}
                    onMouseDown={(eventDown) => {
                      if (!activeParticipant) return;
                      eventDown.preventDefault();
                      startDrag(date);
                    }}
                    style={{
                      backgroundColor: isMineSelected
                        ? `${activeParticipantColor}55`
                        : undefined,
                      cursor: activeParticipant ? "pointer" : "default",
                    }}
                  />
                </>
              );
            }}
          />

          <div className="legend">
            {participants.map((participant) => (
              <span key={participant.id} className="legend-item">
                <span
                  className="legend-swatch"
                  style={{ backgroundColor: participant.color ?? "#6b7280" }}
                />
                {participant.name}
                {participant.id === activeParticipantId ? " (you)" : ""}
                {participant.id !== activeParticipantId ? (
                  <button
                    className="legend-remove"
                    disabled={busy}
                    onClick={() => removeParticipant(participant)}
                  >
                    Remove
                  </button>
                ) : null}
              </span>
            ))}
          </div>

          {participantsWithAvailabilityCount >= 2 ? (
            <div className="search-panel">
              <div className="search-title">Search availability</div>
              <div className="row-wrap">
                <label className="inline-label">
                  Consecutive days
                  <input
                    type="number"
                    min={1}
                    value={minConsecutiveDays}
                    onChange={(eventChange) =>
                      setMinConsecutiveDays(Math.max(1, Number(eventChange.target.value) || 1))
                    }
                    className="mini-input"
                  />
                </label>
                <label className="inline-label">
                  People needed
                  <input
                    type="number"
                    min={1}
                    max={Math.max(1, participants.length)}
                    value={effectiveMinPeople}
                    onChange={(eventChange) => {
                      setHasChangedMinPeopleRequired(true);
                      setMinPeopleRequired(Math.max(1, Number(eventChange.target.value) || 1));
                    }}
                    className="mini-input"
                  />
                  <span>of {participants.length}</span>
                </label>
              </div>

              <div className="ranges-panel">
                <strong>Matching ranges</strong>
                <div className="row-wrap">
                  {matchingRanges.length > 0 ? (
                    matchingRanges.map((range) => (
                      <button
                        key={`${range.startKey}-${range.endKey}`}
                        onClick={() => setCalendarMonth(keyToDate(range.startKey))}
                        title="Jump calendar to this range"
                      >
                        {rangeLabel(range.startKey, range.endKey)} ({range.length} days)
                      </button>
                    ))
                  ) : (
                    <span className="inline-note">
                      No ranges found for {minConsecutiveDays}+ consecutive days with{" "}
                      {effectiveMinPeople}+ people.
                    </span>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default App;
