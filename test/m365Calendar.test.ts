import "./setup";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { identityFromPerson, searchMyCalendar, type CalendarIdentity } from "../src/services/graphCalendar";

type Person = { name?: string; address?: string };

function event(id: string, startUtc: string, people: Person[] = [], organizer: Person = {}) {
  return {
    id,
    subject: `Meeting ${id}`,
    start: { dateTime: startUtc, timeZone: "UTC" },
    end: { dateTime: startUtc, timeZone: "UTC" },
    attendees: people.map((emailAddress) => ({ emailAddress })),
    organizer: { emailAddress: organizer },
  };
}

function graphFetch(value: unknown[], seen: { url: string; prefer?: string }[] = []) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), prefer: (init?.headers as Record<string, string>)?.Prefer });
    return new Response(JSON.stringify({ value }), { status: 200 });
  }) as typeof fetch;
}

const NOW = "2026-12-06T20:00:00.000Z";

async function atNow<T>(run: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: new Date(NOW) });
  try {
    return await run();
  } finally {
    mock.timers.reset();
  }
}

const everyone = async () => ({ names: [], addresses: [] });

describe("calendar upcoming events", () => {
  const rows = [
    event("past", "2026-12-04T15:00:00.0000000"),
    event("soon", "2026-12-08T15:00:00.0000000"),
    event("later", "2026-12-10T15:00:00.0000000"),
  ];

  it("returns only past events when end is omitted", async () => {
    const result = await atNow(() => searchMyCalendar("t", {}, graphFetch(rows), everyone));
    assert.match(result, /Id: past/);
    assert.doesNotMatch(result, /Id: soon|Id: later/);
  });

  it("honors a future end window, soonest first, starting at now by default", async () => {
    const seen: { url: string }[] = [];
    const result = await atNow(() =>
      searchMyCalendar("t", { end: "2026-12-12T00:00:00Z" }, graphFetch(rows, seen), everyone)
    );
    assert.match(result, /Id: soon/);
    assert.match(result, /Id: later/);
    assert.ok(result.indexOf("Id: soon") < result.indexOf("Id: later"));
    assert.match(decodeURIComponent(seen[0].url), /startDateTime=2026-12-06T20:00:00.000Z/);
    assert.match(decodeURIComponent(seen[0].url), /endDateTime=2026-12-12T00:00:00.000Z/);
  });

  it("sorts soonest first for a window that starts in the past but ends in the future", async () => {
    const result = await atNow(() =>
      searchMyCalendar(
        "t",
        { start: "2026-12-01T00:00:00Z", end: "2026-12-12T00:00:00Z" },
        graphFetch(rows),
        everyone
      )
    );
    assert.ok(result.indexOf("Id: past") < result.indexOf("Id: soon"));
    assert.ok(result.indexOf("Id: soon") < result.indexOf("Id: later"));
  });

  it("keeps newest-first for a window that ended in the past", async () => {
    const pastRows = [
      event("a", "2026-12-01T15:00:00.0000000"),
      event("b", "2026-12-03T15:00:00.0000000"),
      event("c", "2026-12-04T15:00:00.0000000"),
    ];
    const result = await atNow(() =>
      searchMyCalendar("t", { start: "2026-12-01", end: "2026-12-05" }, graphFetch(pastRows), everyone)
    );
    assert.ok(result.indexOf("Id: c") < result.indexOf("Id: b"));
    assert.ok(result.indexOf("Id: b") < result.indexOf("Id: a"));
  });
});

describe("calendar windows in US Central", () => {
  async function window(args: { start?: string; end?: string }) {
    const seen: { url: string }[] = [];
    await atNow(() => searchMyCalendar("t", args, graphFetch([], seen), everyone));
    const params = new URL(seen[0].url).searchParams;
    return [params.get("startDateTime"), params.get("endDateTime")];
  }

  it("covers the whole Central day when start and end are the same date", async () => {
    assert.deepEqual(await window({ start: "2026-12-07", end: "2026-12-07" }), [
      "2026-12-07T06:00:00.000Z",
      "2026-12-08T05:59:59.999Z",
    ]);
  });

  it("starts a date-only start at Central midnight and ends a date-only end at day's end", async () => {
    assert.deepEqual(await window({ start: "2026-12-08", end: "2026-12-10" }), [
      "2026-12-08T06:00:00.000Z",
      "2026-12-11T05:59:59.999Z",
    ]);
  });

  it("reads offset-less datetimes as Central wall time and keeps explicit offsets", async () => {
    assert.deepEqual(await window({ start: "2026-12-08T09:00", end: "2026-12-08T17:00:00-05:00" }), [
      "2026-12-08T15:00:00.000Z",
      "2026-12-08T22:00:00.000Z",
    ]);
  });

  it("uses CDT offsets in summer", async () => {
    assert.deepEqual(await window({ start: "2026-07-01", end: "2026-07-01" }), [
      "2026-07-01T05:00:00.000Z",
      "2026-07-02T04:59:59.999Z",
    ]);
  });

  it("returns the whole Central day soonest first, including an evening event", async () => {
    const result = await atNow(() =>
      searchMyCalendar(
        "t",
        { start: "2026-12-07", end: "2026-12-07" },
        graphFetch([
          event("evening", "2026-12-08T01:30:00.0000000"), // Mon 7:30 PM CST
          event("morning", "2026-12-07T15:00:00.0000000"),
        ]),
        everyone
      )
    );
    assert.ok(result.indexOf("Id: morning") < result.indexOf("Id: evening"));
  });

  it("rejects an invalid date and an inverted window", async () => {
    await assert.rejects(() => window({ end: "2026-02-30" }), /Invalid calendar date/);
    await assert.rejects(() => window({ start: "2026-12-09", end: "2026-12-08" }), /before end/);
  });
});

describe("calendar time zones", () => {
  it("asks Graph for UTC and compares UTC wall-clock text against now", async () => {
    const seen: { url: string; prefer?: string }[] = [];
    const result = await atNow(() =>
      searchMyCalendar(
        "t",
        {},
        graphFetch(
          [
            event("earlier-today", "2026-12-06T19:00:00.0000000"),
            event("tonight", "2026-12-06T21:00:00.0000000"),
          ],
          seen
        ),
        everyone
      )
    );
    assert.equal(seen[0].prefer, 'outlook.timezone="UTC"');
    assert.match(result, /Id: earlier-today/);
    assert.doesNotMatch(result, /Id: tonight/);
  });

  it("prints times in US Central", async () => {
    const result = await atNow(() =>
      searchMyCalendar(
        "t",
        {},
        graphFetch([event("a", "2026-12-06T18:00:00.0000000"), event("b", "2026-07-01T14:30:00.0000000")]),
        everyone
      )
    );
    assert.match(result, /Start: Sun 2026-12-06 12:00 PM CST/);
    assert.match(result, /Start: Wed 2026-07-01 9:30 AM CDT/);
  });
});

describe("calendar attendee matching", () => {
  const rows = [
    event("first-last", "2026-12-01T15:00:00", [{ name: "Adam Smith", address: "adam.smith@example.com" }]),
    event("last-first", "2026-12-02T15:00:00", [{ name: "Smith, Adam", address: "asmith@example.com" }]),
    event("organizer", "2026-12-03T15:00:00", [], { name: "Adam Jones", address: "ajones@example.com" }),
    event("substring", "2026-12-04T15:00:00", [{ name: "Adamson Lee" }]),
    event("other", "2026-12-05T15:00:00", [{ name: "Pat Jones", address: "pat@example.com" }]),
  ];

  async function ids(identity: { names: string[]; addresses: string[] }) {
    const result = await atNow(() => searchMyCalendar("t", { limit: 10 }, graphFetch(rows), async () => identity));
    return [...result.matchAll(/Id: (\S+)/g)].map((match) => match[1]).sort();
  }

  it("matches a first name as a whole word in any order", async () => {
    assert.deepEqual(await ids({ names: ["adam"], addresses: [] }), ["first-last", "last-first", "organizer"]);
  });

  it("requires every requested token", async () => {
    assert.deepEqual(await ids({ names: ["adam smith"], addresses: [] }), ["first-last", "last-first"]);
  });

  it("still matches an exact email address", async () => {
    assert.deepEqual(await ids({ names: [], addresses: ["pat@example.com"] }), ["other"]);
  });

  it("splits a directory person into display name, exact aliases, and addresses", () => {
    assert.deepEqual(identityFromPerson("Adam Smith", ["Adam", "Adam.Smith@Example.com"]), {
      names: [],
      fullNames: ["adam smith"],
      exactNames: ["adam"],
      addresses: ["adam.smith@example.com"],
    });
  });
});

describe("calendar resolved-person matching", () => {
  const rows = [
    event("val-lopez", "2026-12-01T15:00:00", [{ name: "Val Lopez" }]),
    event("val-exact", "2026-12-02T15:00:00", [{ name: "Val" }]),
    event("valerie-smith", "2026-12-03T15:00:00", [{ name: "Smith, Valerie" }]),
    event("by-address", "2026-12-04T15:00:00", [{ name: "V. S.", address: "valerie.smith@example.com" }]),
    event("organizer", "2026-12-05T15:00:00", [], { name: "Valerie Smith" }),
    event("unrelated", "2026-12-05T16:00:00", [{ name: "Pat Jones" }]),
  ];
  const valerie = identityFromPerson("Valerie Smith", ["Val", "valerie.smith@example.com"]);

  async function ids(identity: CalendarIdentity) {
    const result = await atNow(() => searchMyCalendar("t", { limit: 10 }, graphFetch(rows), async () => identity));
    return [...result.matchAll(/Id: (\S+)/g)].map((match) => match[1]).sort();
  }

  it("matches all display-name tokens, an exact alias, or an address, but not a single-token alias", async () => {
    assert.deepEqual(await ids(valerie), ["by-address", "organizer", "val-exact", "valerie-smith"]);
  });

  it("does not match a participant that merely contains the alias word", async () => {
    assert.ok(!(await ids(valerie)).includes("val-lopez"));
  });

  it("still token-matches an unresolved free-text name", async () => {
    assert.deepEqual(await ids({ names: ["val"], addresses: [] }), ["val-exact", "val-lopez"]);
  });
});

describe("calendar output addresses", () => {
  it("shows Name <address> for organizer and attendees", async () => {
    const result = await atNow(() =>
      searchMyCalendar(
        "t",
        {},
        graphFetch([
          event(
            "a",
            "2026-12-01T15:00:00",
            [{ name: "Adam Smith", address: "adam@example.com" }, { address: "bare@example.com" }],
            { name: "Boss", address: "boss@example.com" }
          ),
        ]),
        everyone
      )
    );
    assert.match(result, /Organizer: Boss <boss@example.com>/);
    assert.match(result, /Attendees: Adam Smith <adam@example.com>, bare@example.com/);
  });
});
