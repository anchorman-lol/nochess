import { Chess } from "chess.js";
import {
  address,
  firstMoveWindow,
  type GameEvent,
  hashHex,
  hostIsWhite,
  KIND,
  parseTc,
  speedOf,
  tagValue,
  termsOf,
} from "./events.ts";

/** 0 is White, 1 is Black. */
export type Seat = 0 | 1;
export type Result = "1-0" | "0-1" | "1/2-1/2" | "*";
export type Game = {
  /**
   * `missing`: no game event, or one this client won't play (bullet, a join that doesn't fit).
   * `cancelled`: the host withdrew the seek, and nothing can join it any more.
   */
  phase: "missing" | "cancelled" | "open" | "playing" | "finished";
  host: string;
  gameId: string;
  addr: string;
  tc: string;
  rated: boolean;
  /** An open game that only this player may join. */
  challenged: string | null;
  /** While open: the last second a join is taken. */
  joinBy: number | null;
  /** Why an open game closed without a join: `withdrawn`, `expired` or `declined: <reason>`. */
  ending: string;
  /** While open: the join the host should accept. Afterwards: the one it did. */
  join: GameEvent | null;
  /** Players and their session keys, White first. */
  players: [string, string] | null;
  sessions: [string, string] | null;
  startedAt: number;
  fen: string;
  sans: string[];
  /** When each move was made, in relay seconds. */
  times: number[];
  ids: string[];
  /** Seconds each side had left after its last move; unused in correspondence. */
  clocks: [number, number];
  /** When the side to move runs out, in relay seconds; null until both have moved once. */
  deadline: number | null;
  /** While a side still owes its first move: when that runs out, in relay seconds. */
  startBy: number | null;
  /** The seat that didn't make its first move in time, which aborted the game. */
  noStart: Seat | null;
  /** Who has a draw offer the other side can still accept. */
  drawOffer: Seat | null;
  result: Result | null;
  termination: string;
  endedAt: number;
  /** The signed events the result rests on, in order. */
  proof: GameEvent[];
};

const byTime = (a: GameEvent, b: GameEvent) =>
  a.created_at - b.created_at || a.id.localeCompare(b.id);
const plyOf = (event: GameEvent) => Number(tagValue(event, "ply"));
const win = (seat: Seat): Result => (seat === 0 ? "1-0" : "0-1");
const other = (seat: Seat) => (1 - seat) as Seat;

export const seatOf = (game: Game, pubkey: string): Seat | null =>
  game.players?.includes(pubkey) ? (game.players.indexOf(pubkey) as Seat) : null;
export const turnOf = (game: Game) => (game.sans.length % 2) as Seat;

/**
 * Rebuilds a game from whatever events a relay returned for it. The same events always give the
 * same game, whoever replays them, so this function is the only judge.
 */
export function replay(events: GameEvent[], host: string, gameId: string): Game {
  const addr = address(host, gameId);
  const chess = new Chess();
  const game: Game = {
    phase: "missing",
    host,
    gameId,
    addr,
    tc: "",
    rated: false,
    challenged: null,
    joinBy: null,
    ending: "",
    join: null,
    players: null,
    sessions: null,
    startedAt: 0,
    fen: chess.fen(),
    sans: [],
    times: [],
    ids: [],
    clocks: [0, 0],
    deadline: null,
    startBy: null,
    noStart: null,
    drawOffer: null,
    result: null,
    termination: "",
    endedAt: 0,
    proof: [],
  };
  const unique = [...new Map(events.map((event) => [event.id, event])).values()].sort(byTime);
  const about = unique.filter((event) => tagValue(event, "a") === addr);
  const lobbies = unique.filter(
    (event) => event.kind === KIND.game && event.pubkey === host && tagValue(event, "d") === gameId,
  );
  const fits = (join: GameEvent, lobby: GameEvent) =>
    join.kind === KIND.join &&
    join.pubkey !== host &&
    termsOf(join).tc === termsOf(lobby).tc &&
    termsOf(join).rated === termsOf(lobby).rated &&
    Boolean(tagValue(join, "session"));
  /** What a game event starts, if the join it names and the salt it reveals fit. */
  const begin = (lobby: GameEvent) => {
    const join = about.find((event) => event.id === tagValue(lobby, "e") && fits(event, lobby));
    const salt = tagValue(lobby, "salt") ?? "";
    const session = tagValue(lobby, "session");
    return tagValue(lobby, "status") === "playing" &&
      join &&
      session &&
      join.pubkey === tagValue(lobby, "p") &&
      hashHex(salt) === tagValue(join, "seed")
      ? { lobby, join, salt, session }
      : null;
  };
  // Once the guest has moved or acted, the host can't cancel the game or start another in its place.
  const played = lobbies.flatMap((lobby) => {
    const start = begin(lobby);
    const reply = about.find(
      (event) =>
        (event.kind === KIND.move || event.kind === KIND.action) &&
        event.pubkey === (start && tagValue(start.join, "session")),
    );
    return start && reply ? { ...start, reply } : [];
  });
  const [first] = played;
  const rival = played.find(
    (start) => start.join.id !== first.join.id || start.session !== first.session,
  );
  // The same start can be out twice with two times: a retry. The guest had seen the one it answered.
  const known = rival
    ? first
    : (played.findLast(({ lobby, reply }) => lobby.created_at <= reply.created_at) ?? first);
  const lobby = known?.lobby ?? lobbies.at(-1);
  if (!lobby) return game;
  const terms = termsOf(lobby);
  const clock = parseTc(terms.tc);
  if (!clock || !speedOf(terms.tc)) return game;
  Object.assign(game, terms);
  game.challenged = tagValue(lobby, "p") ?? null;
  const declined = about.find(
    (event) =>
      event.kind === KIND.join && event.pubkey === game.challenged && tagValue(event, "decline"),
  );
  if (tagValue(lobby, "status") === "cancelled" || (declined && !tagValue(lobby, "e"))) {
    game.phase = "cancelled";
    game.ending = declined
      ? `declined: ${tagValue(declined, "decline")}`
      : (tagValue(lobby, "reason") ?? "withdrawn");
    return game;
  }

  if (tagValue(lobby, "status") === "open") {
    game.phase = "open";
    game.joinBy = Number(tagValue(lobby, "expiration")) || null;
    game.join =
      about.find(
        (join) =>
          fits(join, lobby) &&
          tagValue(join, "seed") === tagValue(lobby, "seed") &&
          join.created_at <= (game.joinBy ?? Infinity) &&
          (!game.challenged || join.pubkey === game.challenged),
      ) ?? null;
    return game;
  }

  const start = begin(lobby);
  if (!start) return game;
  const { join, salt, session: hostSession } = start;
  const hostSeat: Seat = hostIsWhite(salt, join.id) ? 0 : 1;
  const players: [string, string] = [host, host];
  const sessions: [string, string] = [hostSession, hostSession];
  players[other(hostSeat)] = join.pubkey;
  sessions[other(hostSeat)] = tagValue(join, "session")!;
  Object.assign(game, {
    phase: "playing",
    challenged: null,
    join,
    players,
    sessions,
    startedAt: lobby.created_at,
  });
  game.proof.push(lobby, join);
  if ("base" in clock) game.clocks = [clock.base, clock.base];

  const moves = about.filter((event) => event.kind === KIND.move);
  const actions = about.filter((event) => event.kind === KIND.action);
  const lastPly = sessions.map((key) =>
    Math.max(0, ...moves.filter((move) => move.pubkey === key).map(plyOf)),
  );
  const offers: ({ ply: number; event: GameEvent } | undefined)[] = [];
  const end = (result: Result, termination: string, at: number, ...proof: GameEvent[]) => {
    Object.assign(game, {
      phase: "finished",
      result,
      termination,
      endedAt: at,
      deadline: null,
      startBy: null,
    });
    game.proof.push(...proof);
  };
  /** The side to move let its first move's time run out: the game is aborted on it. */
  const noStart = (by: GameEvent) => {
    game.noStart = turnOf(game);
    end("*", "no start", game.startBy!, by);
  };
  const attempt = (san: string) => {
    try {
      const made = chess.move(san, { strict: true });
      chess.undo();
      return made.san === san ? made.after : null;
    } catch {
      return null;
    }
  };

  if (rival)
    end(
      win(other(hostSeat)),
      "equivocation",
      rival.lobby.created_at,
      ...new Set([first.reply, rival.lobby, rival.join, rival.reply]),
    );
  while (!game.result) {
    const n = game.sans.length;
    const turn = turnOf(game);
    const last = game.times.at(-1) ?? game.startedAt;
    game.startBy = n < 2 ? last + firstMoveWindow(terms.tc) : null;
    const late = (event: GameEvent) => game.startBy !== null && event.created_at > game.startBy;
    // Offers first: an offer and its acceptance can carry the same second.
    const taken = actions.filter((event) => plyOf(event) === n);
    const isOffer = (event: GameEvent) => tagValue(event, "action") === "draw-offer";
    for (const action of [...taken.filter(isOffer), ...taken.filter((e) => !isOffer(e))]) {
      const seat = sessions.indexOf(action.pubkey) as Seat;
      const what = tagValue(action, "action");
      // An ending the same player played on after was written later, so it doesn't count.
      if (!(seat in sessions) || game.result || (what !== "draw-offer" && lastPly[seat] > n))
        continue;
      const offer = offers[other(seat)];
      if (what === "draw-offer") offers[seat] = { ply: n, event: action };
      else if (what === "abort" || what === "resign") {
        if (late(action)) noStart(action);
        else if (n < 2) end("*", "aborted", action.created_at, action);
        else if (what === "resign") end(win(other(seat)), "resignation", action.created_at, action);
      } else if (what === "draw-accept" && offer && n - offer.ply <= 1)
        end("1/2-1/2", "agreement", action.created_at, offer.event, action);
    }
    if (game.result) break;

    game.deadline =
      n < 2 ? null : "days" in clock ? last + clock.days * 86_400 : last + game.clocks[turn];
    const { deadline } = game;
    const prev = game.ids.at(-1) ?? join.id;
    const tried = moves.filter(
      (move) =>
        plyOf(move) === n + 1 &&
        move.pubkey === sessions[turn] &&
        tagValue(move, "e") === prev &&
        attempt(move.content) === tagValue(move, "fen"),
    );
    if (new Set(tried.map((move) => move.content)).size > 1) {
      end(win(other(turn)), "equivocation", tried[1].created_at, tried[0], tried[1]);
      break;
    }
    const [move] = tried;
    if (move && late(move)) {
      noStart(move);
      break;
    }
    if (move && deadline !== null && move.created_at > deadline) {
      end(win(other(turn)), "time", deadline, move);
      break;
    }
    if (!move) {
      const claim = actions.find(
        (event) =>
          plyOf(event) === n &&
          event.pubkey === sessions[other(turn)] &&
          tagValue(event, "action") === "claim-time" &&
          (late(event) || (deadline !== null && event.created_at > deadline)),
      );
      if (claim && n < 2) noStart(claim);
      else if (claim) end(win(other(turn)), "time", deadline!, claim);
      break;
    }

    const at = Math.max(move.created_at, last);
    chess.move(move.content);
    if ("base" in clock && deadline !== null) game.clocks[turn] = deadline - at + clock.inc;
    game.fen = chess.fen();
    game.sans.push(move.content);
    game.times.push(at);
    game.ids.push(move.id);
    game.proof.push(move);
    if (chess.isCheckmate()) end(win(turn), "checkmate", at);
    else if (chess.isGameOver())
      end(
        "1/2-1/2",
        chess.isStalemate()
          ? "stalemate"
          : chess.isInsufficientMaterial()
            ? "insufficient material"
            : chess.isThreefoldRepetition()
              ? "threefold repetition"
              : "fifty-move rule",
        at,
      );
  }

  const open = ([0, 1] as const).find((seat) => {
    const offer = offers[seat];
    return offer && game.sans.length - offer.ply <= 1;
  });
  game.drawOffer = game.result ? null : (open ?? null);
  return game;
}
