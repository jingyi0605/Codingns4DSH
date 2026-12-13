import { SVG_NS } from './constants.js'

export type CloudComputerIconName =
  | 'panelLeft'
  | 'chevronDown'
  | 'chevronRight'
  | 'refresh'
  | 'close'
  | 'takeover'
  | 'release'
  | 'folder'
  | 'terminal'
  | 'browser'
  | 'keyboard'
  | 'clipboard'
  | 'sessions'
  | 'snapshots'
  | 'star'
  | 'pulse'
  | 'edit'
  | 'trash'
  | 'play'
  | 'stop'
  | 'restart'
  | 'plus'
  | 'download'
  | 'upgrade'
  | 'link'
  | 'pip'
  | 'zoomIn'
  | 'zoomOut'

type IconShape = readonly [tag: string, attrs: Record<string, string>]

const line = (x1: string, y1: string, x2: string, y2: string): IconShape => ['line', { x1, y1, x2, y2 }]
const polyline = (points: string): IconShape => ['polyline', { points }]
const path = (d: string): IconShape => ['path', { d }]
const rect = (x: string, y: string, width: string, height: string, rx: string): IconShape => ['rect', { x, y, width, height, rx }]
const circle = (cx: string, cy: string, r: string): IconShape => ['circle', { cx, cy, r }]

const ICON_SHAPES: Record<CloudComputerIconName, readonly IconShape[]> = {
  panelLeft: [rect('3', '4', '18', '16', '2'), line('9', '4', '9', '20')],
  chevronDown: [polyline('6 9 12 15 18 9')],
  chevronRight: [polyline('9 6 15 12 9 18')],
  refresh: [path('M21 12a9 9 0 1 1-2.64-6.36'), polyline('21 3 21 9 15 9')],
  close: [line('18', '6', '6', '18'), line('6', '6', '18', '18')],
  takeover: [path('M5 3l14 8-6.5 1.8L10.7 19 5 3z')],
  release: [rect('5', '11', '14', '10', '2'), path('M8 11V7a4 4 0 0 1 7.6-1.7')],
  folder: [path('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z')],
  terminal: [rect('3', '4', '18', '16', '2'), polyline('7 9 10 12 7 15'), line('12', '15', '17', '15')],
  browser: [circle('12', '12', '9'), line('3', '12', '21', '12'), path('M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18')],
  keyboard: [
    rect('2', '5', '20', '14', '2'),
    line('6', '9', '6.01', '9'),
    line('10', '9', '10.01', '9'),
    line('14', '9', '14.01', '9'),
    line('18', '9', '18.01', '9'),
    line('7', '15', '17', '15'),
  ],
  clipboard: [
    rect('5', '4', '14', '17', '2'),
    path('M9 4.5h6a1 1 0 0 0-1-1.5h-4a1 1 0 0 0-1 1.5z'),
    line('9', '11', '15', '11'),
    line('9', '15', '13', '15'),
  ],
  sessions: [rect('3', '4', '14', '10', '2'), path('M7 18h12a2 2 0 0 0 2-2V8')],
  snapshots: [circle('12', '12', '9'), polyline('12 7 12 12 15.5 14')],
  star: [['polygon', { points: '12 3 14.9 8.9 21.4 9.8 16.7 14.4 17.8 20.9 12 17.8 6.2 20.9 7.3 14.4 2.6 9.8 9.1 8.9 12 3' }]],
  pulse: [polyline('3 12 7 12 10 5 14 19 17 12 21 12')],
  edit: [path('M12 20h9'), path('M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z')],
  trash: [polyline('3 6 5 6 21 6'), path('M8 6V4h8v2'), path('M6 6l1 14h10l1-14')],
  play: [['polygon', { points: '6 4 20 12 6 20 6 4' }]],
  stop: [rect('6', '6', '12', '12', '2')],
  restart: [path('M3 12a9 9 0 1 0 3-6.7L3 8'), polyline('3 3 3 8 8 8')],
  plus: [line('12', '5', '12', '19'), line('5', '12', '19', '12')],
  download: [path('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'), polyline('7 10 12 15 17 10'), line('12', '15', '12', '3')],
  upgrade: [circle('12', '12', '9'), polyline('8 12 12 8 16 12'), line('12', '16', '12', '8')],
  link: [
    path('M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71'),
    path('M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'),
  ],
  pip: [rect('2', '4', '20', '16', '2'), rect('11', '11', '9', '7', '1')],
  zoomIn: [circle('11', '11', '7'), line('21', '21', '16.65', '16.65'), line('11', '8', '11', '14'), line('8', '11', '14', '11')],
  zoomOut: [circle('11', '11', '7'), line('21', '21', '16.65', '16.65'), line('8', '11', '14', '11')],
}

/** 24×24 线性图标，颜色跟随 currentColor。 */
export function createToolbarIconSvg(dom: Document, name: CloudComputerIconName, size: number): SVGSVGElement {
  const svg = dom.createElementNS(SVG_NS, 'svg') as unknown as SVGSVGElement
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.9')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const [tag, attrs] of ICON_SHAPES[name]) {
    const el = dom.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value)
    svg.append(el)
  }
  return svg
}
