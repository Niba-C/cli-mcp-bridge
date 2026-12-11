export function probeNativeWrite(executable: string): Promise<{
  readonly cases: readonly { readonly decision: string; readonly pass: boolean }[];
  readonly blocker?: string;
}>;
