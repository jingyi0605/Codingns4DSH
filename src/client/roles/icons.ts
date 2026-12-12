import { createElement } from 'react'
import type { ReactElement } from 'react'

export interface RoleIconProps {
  readonly size?: number
  readonly color?: string
}

function svg(size: number, children: readonly ReactElement[], color = 'currentColor'): ReactElement {
  return createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: 1.85,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    style: { display: 'block', flex: 'none' },
  }, ...children)
}

export function RoleBadgeNavIcon({ size = 16 }: { readonly size?: number; readonly active?: boolean }): ReactElement {
  return svg(size, [
    createElement('rect', { key: 'r', x: 4, y: 5, width: 16, height: 15, rx: 3 }),
    createElement('line', { key: 'l', x1: 9, y1: 2.5, x2: 15, y2: 2.5 }),
    createElement('circle', { key: 'c', cx: 12, cy: 11, r: 2.3 }),
    createElement('path', { key: 'p', d: 'M8.2 17c.8-1.6 2.2-2.4 3.8-2.4s3 .8 3.8 2.4' }),
  ])
}

export function PlusIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('line', { key: 'v', x1: 12, y1: 5, x2: 12, y2: 19 }),
    createElement('line', { key: 'h', x1: 5, y1: 12, x2: 19, y2: 12 }),
  ])
}

export function SparklesIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('path', { key: 'a', d: 'M12 3l1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3z' }),
    createElement('path', { key: 'b', d: 'M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z' }),
  ])
}

export function RefreshIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('path', { key: 'a', d: 'M20 11a8 8 0 0 0-14.6-4.5L4 8' }),
    createElement('polyline', { key: 'b', points: '4 4 4 8 8 8' }),
    createElement('path', { key: 'c', d: 'M4 13a8 8 0 0 0 14.6 4.5L20 16' }),
    createElement('polyline', { key: 'd', points: '20 20 20 16 16 16' }),
  ])
}

export function FolderIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('path', { key: 'f', d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }),
  ])
}

export function SearchIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('circle', { key: 'c', cx: 11, cy: 11, r: 7 }),
    createElement('line', { key: 'l', x1: 20, y1: 20, x2: 16.2, y2: 16.2 }),
  ])
}

export function EditIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('path', { key: 'p', d: 'M12 20h9' }),
    createElement('path', { key: 'b', d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z' }),
  ])
}

export function CopyIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('rect', { key: 'r', x: 9, y: 9, width: 11, height: 11, rx: 2 }),
    createElement('path', { key: 'p', d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }),
  ])
}

export function TrashIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('polyline', { key: 't', points: '3 6 5 6 21 6' }),
    createElement('path', { key: 'b', d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6h12z' }),
  ])
}

export function UploadIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('path', { key: 'a', d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
    createElement('polyline', { key: 'b', points: '17 8 12 3 7 8' }),
    createElement('line', { key: 'c', x1: 12, y1: 3, x2: 12, y2: 15 }),
  ])
}

export function CloseIcon({ size = 15 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('line', { key: 'a', x1: 18, y1: 6, x2: 6, y2: 18 }),
    createElement('line', { key: 'b', x1: 6, y1: 6, x2: 18, y2: 18 }),
  ])
}

export function CheckIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('polyline', { key: 'p', points: '5 12.5 10 17.5 19 7' }),
  ])
}

export function ChevronDownIcon({ size = 14 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('polyline', { key: 'p', points: '6 9 12 15 18 9' }),
  ])
}

export function BoltIcon({ size = 11 }: RoleIconProps): ReactElement {
  return svg(size, [
    createElement('polygon', { key: 'p', points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }),
  ])
}
