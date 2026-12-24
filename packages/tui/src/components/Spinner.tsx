/**
 * Animated geometric sparkle spinner with live elapsed seconds.
 */

import { Box, Text } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { SPINNER_FRAMES } from "./helpers.ts";

export interface SpinnerProps {
  readonly label: string;
  readonly colorEnabled: boolean;
}

const SPINNER_INTERVAL_MS = 80;

/**
 * Render an animated spinner frame alongside a status label and elapsed seconds.
 */
export function Spinner({ label, colorEnabled }: SpinnerProps): ReactNode {
  const [frameIndex, setFrameIndex] = useState(0);
  const [startedAt] = useState(() => Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrameIndex((prev) => prev + 1);
      setElapsedMs(Date.now() - startedAt);
    }, SPINNER_INTERVAL_MS);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    return () => {
      clearInterval(timer);
    };
  }, [startedAt]);

  const frame = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length] ?? "·";
  const elapsedSec = (elapsedMs / 1000).toFixed(1);

  return (
    <Box>
      <Text color={colorEnabled ? THEME_HEX.accent : undefined}>{frame} </Text>
      <Text>{label}</Text>
      <Text color={colorEnabled ? THEME_HEX.muted : undefined}> {elapsedSec}s</Text>
    </Box>
  );
}
