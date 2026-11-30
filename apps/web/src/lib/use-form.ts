"use client";

import { useEffect, useRef, useState } from "react";

type Rules<T> = { [K in keyof T]?: (value: T[K], all: T) => string | undefined };

/** localStorage, which can be missing or throw (private windows, blocked storage). */
const storage = {
  read(key: string): unknown {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  },
  write(key: string, value: unknown) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // A draft that cannot be kept is no reason to break the form.
    }
  },
  remove(key: string) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // As above.
    }
  },
};

/**
 * Blur-first validation: a field is quiet until it has been left once. An error clears the moment
 * the person focuses or edits the field. Submit is never disabled; submitting touches everything.
 *
 * With `draftKey`, unsaved values are kept in this browser as they are typed and come back after
 * a refresh or an accidental navigation; `draftRestored` says when that happened. Call
 * `clearDraft()` once the form is saved, or `discardDraft()` to start over.
 */
export function useForm<T extends Record<string, string | boolean>>(initial: T, rules: Rules<T>, opts: { draftKey?: string } = {}) {
  const [values, setValues] = useState<T>(initial);
  const [touched, setTouched] = useState<Partial<Record<keyof T, boolean>>>({});
  const [shown, setShown] = useState<Partial<Record<keyof T, string>>>({});
  const [draftRestored, setDraftRestored] = useState(false);
  const draftReady = useRef(false);
  const { draftKey } = opts;

  // Restore after mount, not during render: the server has no access to this browser's storage.
  useEffect(() => {
    if (!draftKey) return;
    const saved = storage.read(draftKey);
    if (saved && typeof saved === "object") {
      const next = { ...initial };
      let changed = false;
      for (const k of Object.keys(initial) as (keyof T)[]) {
        const v = (saved as Record<string, unknown>)[k as string];
        if (typeof v === typeof initial[k] && v !== initial[k]) {
          next[k] = v as T[keyof T];
          changed = true;
        }
      }
      if (changed) {
        setValues(next);
        setDraftRestored(true);
      }
    }
    draftReady.current = true;
    // Runs once per form, deliberately not on `initial`, which is a fresh object on every render.
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey || !draftReady.current) return;
    const untouched = (Object.keys(initial) as (keyof T)[]).every((k) => values[k] === initial[k]);
    if (untouched) storage.remove(draftKey);
    else storage.write(draftKey, values);
  }, [draftKey, values]);

  const check = (name: keyof T, v: T) => rules[name]?.(v[name], v);

  return {
    values,
    draftRestored,
    clearDraft() {
      if (draftKey) storage.remove(draftKey);
    },
    discardDraft() {
      if (draftKey) storage.remove(draftKey);
      setValues(initial);
      setShown({});
      setTouched({});
      setDraftRestored(false);
    },
    setValue<K extends keyof T>(name: K, value: T[K]) {
      const next = { ...values, [name]: value };
      setValues(next);
      if (shown[name]) setShown((s) => ({ ...s, [name]: undefined }));
    },
    onBlur(name: keyof T) {
      setTouched((t) => ({ ...t, [name]: true }));
      setShown((s) => ({ ...s, [name]: check(name, values) }));
    },
    onFocus(name: keyof T) {
      if (shown[name]) setShown((s) => ({ ...s, [name]: undefined }));
    },
    error: (name: keyof T) => shown[name],
    touched: (name: keyof T) => !!touched[name],
    /** Validates every field; returns the first invalid field name, or undefined if all pass. */
    validateAll(): keyof T | undefined {
      const errs: Partial<Record<keyof T, string>> = {};
      let first: keyof T | undefined;
      for (const name of Object.keys(values) as (keyof T)[]) {
        const e = check(name, values);
        if (e) {
          errs[name] = e;
          first ??= name;
        }
      }
      setShown(errs);
      setTouched(Object.fromEntries(Object.keys(values).map((k) => [k, true])) as Partial<Record<keyof T, boolean>>);
      return first;
    },
  };
}
