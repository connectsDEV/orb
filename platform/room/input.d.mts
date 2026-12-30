export type InputSample = Readonly<{
  /** Horizontal movement, positive to the right. */
  x: number;
  /** Depth movement, positive down. The combined (x, z) vector has length at most 1. */
  z: number;
  /** New interaction presses since the last sample; held controls share one logical press. */
  interactions: number;
}>;

export type InputOptions = Readonly<{
  /** Dedicated descendants of the surface, one element per control. Set touch-action: none on them. */
  touch?: Readonly<Partial<Record<'left' | 'right' | 'up' | 'down' | 'interact', HTMLElement>>>;
  /** Supply controller state, return null for none, or return undefined to read the default standard pad in slot zero. */
  readGamepad?: () => Readonly<{
    /** Supply the slot index for hardware to receive disconnect handling. Omit it for emulated state. */
    index?: number;
    axes: readonly number[];
    buttons: readonly Readonly<{ pressed: boolean }>[];
  }> | null | undefined;
}>;

export type MountedInput = Readonly<{
  /** Poll in the foreground; returns and consumes interaction presses and polls the controller. */
  sample(): InputSample;
  /** Clear held and pending input, release pointer captures, and remove all listeners. Idempotent. */
  dispose(): void;
}>;

/** Mount on a dedicated, focusable game surface (e.g. tabindex="0") in the active document. */
export function mountInput(surface: HTMLElement, options?: InputOptions): MountedInput;
