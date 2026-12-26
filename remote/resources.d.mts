export type PhoneResources = {
  cpu_percent: number | null
  cores: number | null
  memory: { used_kib: number; total_kib: number } | null
}
export function resourcePanel(section: HTMLElement): (data?: PhoneResources | null) => void
export function watchResources(
  render: ReturnType<typeof resourcePanel>,
  read: () => Promise<PhoneResources | null>,
): (visible: boolean) => void
