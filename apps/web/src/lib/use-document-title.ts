"use client";

import { useEffect } from "react";

/**
 * Names the browser tab after something only known once data loads, like a monitor's name.
 * The route's layout sets a generic title first ("Monitor · Uptime"); this replaces it. There is
 * no cleanup: the next route's own title takes over on navigation.
 */
export function useDocumentTitle(title: string | undefined) {
  useEffect(() => {
    if (title) document.title = `${title} · Uptime`;
  }, [title]);
}
