import type { CodingNsTranslator } from '../../locale.js'
import type { SelectOption } from '../ui.js'

export const RESOLUTION_SELECT_OPTIONS: readonly SelectOption[] = [
  { value: '1280x800', label: '1280 × 800' },
  { value: '1440x900', label: '1440 × 900' },
  { value: '1920x1080', label: '1920 × 1080' },
  { value: '2560x1440', label: '2560 × 1440' },
]

/** 本机安装时可选的内存上限；远程部署命令里额外提供 12/16 GB。 */
export function memorySelectOptions(t: CodingNsTranslator, extended: boolean): readonly SelectOption[] {
  const base: SelectOption[] = [
    { value: '2g', label: '2 GB' },
    { value: '3g', label: t('cloudComputer.installLocalMemoryRecommended') },
    { value: '4g', label: '4 GB' },
    { value: '6g', label: '6 GB' },
    { value: '8g', label: '8 GB' },
  ]
  return extended ? [...base, { value: '12g', label: '12 GB' }, { value: '16g', label: '16 GB' }] : base
}

export function cpuSelectOptions(t: CodingNsTranslator): readonly SelectOption[] {
  return [
    { value: '1', label: '1' },
    { value: '2', label: t('cloudComputer.installLocalCpusRecommended') },
    { value: '4', label: '4' },
    { value: '8', label: '8' },
  ]
}

export const SHM_SELECT_OPTIONS: readonly SelectOption[] = [
  { value: '256m', label: '256 MB' },
  { value: '512m', label: '512 MB' },
  { value: '1g', label: '1 GB' },
  { value: '2g', label: '2 GB' },
  { value: '4g', label: '4 GB' },
  { value: '6g', label: '6 GB' },
  { value: '8g', label: '8 GB' },
]

export const PIDS_SELECT_OPTIONS: readonly SelectOption[] = [
  { value: '512', label: '512' },
  { value: '1024', label: '1024' },
  { value: '2048', label: '2048' },
  { value: '4096', label: '4096' },
]

/** 把 `1920x1080` 拆成宽高；解析失败时回退到默认值。 */
export function parseResolutionValue(
  value: string,
  fallbackWidth: number,
  fallbackHeight: number,
): { readonly screenWidth: number; readonly screenHeight: number } {
  const [rawW, rawH] = value.split('x')
  return {
    screenWidth: Number.parseInt(rawW ?? '', 10) || fallbackWidth,
    screenHeight: Number.parseInt(rawH ?? '', 10) || fallbackHeight,
  }
}
