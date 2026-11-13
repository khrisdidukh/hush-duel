// A tiny activity log that shows players exactly what crosses the wire, and what never does.
import { useEffect, useState } from "react";

export interface LogEntry {
  id: number;
  at: number;
  kind: "tx" | "fhe" | "info" | "error";
  text: string;
  hash?: string; // transaction hash
  handle?: string; // ciphertext handle
}

let entries: LogEntry[] = [];
let seq = 0;
const listeners = new Set<(e: LogEntry[]) => void>();

export function log(e: Omit<LogEntry, "id" | "at">) {
  entries = [{ ...e, id: ++seq, at: Date.now() }, ...entries].slice(0, 60);
  listeners.forEach((l) => l(entries));
}

export function useLog() {
  const [list, setList] = useState(entries);
  useEffect(() => {
    listeners.add(setList);
    return () => {
      listeners.delete(setList);
    };
  }, []);
  return list;
}
