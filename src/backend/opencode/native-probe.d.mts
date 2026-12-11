export function probeNativeWrite(executable: string): Promise<{
  readonly cases: readonly { readonly tool: "write" | "edit"; readonly decision: string; readonly pass: boolean; readonly pluginVerified?: boolean; readonly catalogVerified?: boolean }[];
  readonly blocker?: string;
}>;
