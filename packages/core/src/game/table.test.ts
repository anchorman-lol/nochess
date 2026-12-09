import { generateSecretKey } from "nostr-tools/pure";
import { expect, test, vi } from "vitest";
import { keySigner, type Net } from "../nostr/net.ts";
import { address, type GameEvent, KIND, sessionOf } from "./events.ts";
import { openGame, Table } from "./table.ts";
import { BLITZ } from "./testkit.ts";

test("the seek, the join and the start all publish a session key with its proof", async () => {
  const published: GameEvent[] = [];
  const listeners: ((event: GameEvent) => void)[] = [];
  const player = () => {
    const signer = keySigner(generateSecretKey());
    const send = async (event: GameEvent) => {
      published.push(event);
      for (const listener of listeners) listener(event);
      return event;
    };
    const net = {
      signer,
      url: "ws://test",
      send,
      publish: async (template: Parameters<Net["publish"]>[0]) => send(await signer.sign(template)),
      subscribe: (_: unknown, onEvent: (event: GameEvent) => void, onEose: () => void) => {
        listeners.push(onEvent);
        for (const event of published) onEvent(event);
        onEose();
        return () => {};
      },
    } as unknown as Net;
    const items = new Map<string, string>();
    const store = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    };
    return { net, store };
  };
  const host = player();
  const guest = player();
  const gameId = await openGame(host.net, host.store, BLITZ);
  const hosting = new Table(host.net, host.net.signer.pubkey, gameId, host.store, () => {});
  const joining = new Table(guest.net, host.net.signer.pubkey, gameId, guest.store, () => {});
  joining.join();
  await vi.waitFor(() => expect(joining.game.phase).toBe("playing"));
  hosting.close();
  joining.close();

  const addr = address(host.net.signer.pubkey, gameId);
  const named = published.filter((event) => event.kind === KIND.game || event.kind === KIND.join);
  expect(named.map((event) => event.kind)).toEqual([KIND.game, KIND.join, KIND.game]);
  for (const event of named) {
    expect(event.tags.find((tag) => tag[0] === "session")).toHaveLength(3);
    expect(sessionOf(event, addr)).not.toBeNull();
  }
});
