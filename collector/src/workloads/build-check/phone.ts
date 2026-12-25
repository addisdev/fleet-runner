/** What build-check needs from a phone, whoever made it. index.ts has the Android one, apple.ts the iPhone. */
import type { A11yNode } from "../../a11y-tree.js";
import type { Actuator, Observation } from "../explore/types.js";

export type Tab = { label: string; x: number; y: number };
export type Version = { name: string; code: number | string };
export type InstallAnswer = { kind: "ok" } | { kind: "skip" | "signer" | "fail"; why: string };

/** Not an answer about the build: posted as `skipped: ...`, which every reader takes as "did not run". */
export class Skip extends Error {}

/** What a store is given while it waits for a build. */
export type StoreWait = {
  /** Give up at this time. */
  until: number;
  /** Renews the lease. */
  beat(): Promise<unknown>;
  /** Keeps a picture with the row. */
  keep(name: string, o: Observation): Promise<void>;
};

export type Phone = {
  hands: Actuator;
  /** Why the phone cannot be used now, or null. */
  ready(): Promise<string | null>;
  /** The copy on the phone, or null when there is none. */
  version(): Promise<Version | null>;
  /** Is `a` a later build than `b`? */
  newer(a: Version, b: Version): boolean;
  install(file: string): Promise<InstallAnswer>;
  uninstall(): Promise<void>;
  /** Wait for the store to put the build on the phone. Throws Skip when it does not. */
  fromStore(w: StoreWait): Promise<void>;
  /** Start the app afresh. */
  open(launchArgs: string[]): Promise<void>;
  /** The main tabs on this screen, or [] when it has none. */
  tabs(nodes: A11yNode[] | null, size: { width: number; height: number }): Tab[];
  /** Put away a sheet that covers the app, the way a person would. */
  putAway(): Promise<void>;
  /** Answer a question the phone asks over the app. Returns what was said, or null when it asked nothing. */
  answerPhone(): Promise<string | null>;
  /** What it means that `inFront` is in front and the app is not. */
  gone(inFront: string): Promise<string>;
  /** Run `fn` at the largest text size, passing it what the app must be launched with. */
  largest<T>(fn: (launchArgs: string[]) => Promise<T>): Promise<T>;
  /** Close the app and leave the phone on its home screen. */
  leave(): Promise<void>;
};
