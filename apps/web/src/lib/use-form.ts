"use client";

import { useState } from "react";

type Rules<T> = { [K in keyof T]?: (value: T[K], all: T) => string | undefined };

/**
 * Blur-first validation: a field is quiet until it has been left once. An error clears the moment
 * the person focuses or edits the field. Submit is never disabled; submitting touches everything.
 */
export function useForm<T extends Record<string, string | boolean>>(initial: T, rules: Rules<T>) {
  const [values, setValues] = useState<T>(initial);
  const [touched, setTouched] = useState<Partial<Record<keyof T, boolean>>>({});
  const [shown, setShown] = useState<Partial<Record<keyof T, string>>>({});

  const check = (name: keyof T, v: T) => rules[name]?.(v[name], v);

  return {
    values,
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
