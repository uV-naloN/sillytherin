// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

const NS = 'http://www.w3.org/2000/svg';

type Attrs = Record<string, string | number>;

/** Build an SVG element without parsing markup. */
export function svgNode(
  tag: string,
  attrs: Attrs = {},
  ...children: SVGElement[]
): SVGElement {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    const attr = document.createAttributeNS(null, name);
    attr.value = String(value);
    node.attributes.setNamedItem(attr);
  }
  node.append(...children);
  return node;
}

/** A 24x24 stroked icon drawn from one path. */
export function icon(path: string, size = 16): SVGElement {
  return svgNode(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true'
    },
    svgNode('path', { d: path })
  );
}

/** The logo; `gradientId` must be unique among the marks on the page. */
export function mark(size: number, gradientId: string): SVGElement {
  const fill = `url(#${gradientId})`;
  return svgNode(
    'svg',
    {
      viewBox: '0 0 220 220',
      width: size,
      height: size,
      'aria-hidden': 'true'
    },
    svgNode(
      'defs',
      {},
      svgNode(
        'linearGradient',
        { id: gradientId, x1: 0, y1: 0, x2: 1, y2: 1 },
        svgNode('stop', { offset: 0, 'stop-color': '#42A5F5' }),
        svgNode('stop', { offset: 1, 'stop-color': '#1565C0' })
      )
    ),
    svgNode(
      'g',
      { transform: 'translate(10 8)' },
      svgNode('path', {
        d: 'M152 68 L156 86 M156 86 L149 97 M156 86 L165 95',
        stroke: '#EF5350',
        'stroke-width': 5,
        'stroke-linecap': 'round',
        fill: 'none'
      }),
      svgNode('path', {
        d: 'M150 52 C150 30 124 22 100 22 C70 22 48 40 48 64 C48 92 76 98 100 104 C128 111 154 120 154 146 C154 172 128 182 100 182 C76 182 54 172 46 150',
        fill: 'none',
        stroke: fill,
        'stroke-width': 34,
        'stroke-linecap': 'round'
      }),
      svgNode('ellipse', {
        cx: 146,
        cy: 50,
        rx: 23,
        ry: 21,
        fill
      }),
      svgNode('circle', { cx: 141, cy: 44, r: 8, fill: '#fff' }),
      svgNode('circle', { cx: 143, cy: 45, r: 4, fill: '#0D1B2A' })
    )
  );
}

const GAUGE_ARC = 'M4 15 A8 8 0 0 1 20 15';

/** Arc length of the effort dial. */
export const GAUGE_LENGTH = Math.PI * 8;

/** The effort dial; the window moves its needle and fill so they animate. */
export function gauge(): SVGElement {
  const arc = { d: GAUGE_ARC, 'stroke-width': 2, 'stroke-linecap': 'round' };
  return svgNode(
    'svg',
    {
      width: 26,
      height: 26,
      viewBox: '0 0 24 24',
      fill: 'none',
      overflow: 'visible',
      'aria-hidden': 'true'
    },
    svgNode(
      'defs',
      {},
      svgNode(
        'linearGradient',
        {
          id: 'st-gauge',
          x1: 4,
          y1: 0,
          x2: 20,
          y2: 0,
          gradientUnits: 'userSpaceOnUse'
        },
        svgNode('stop', { offset: 0, 'stop-color': '#22c55e' }),
        svgNode('stop', { offset: '.55', 'stop-color': '#f59e0b' }),
        svgNode('stop', { offset: 1, 'stop-color': '#ef4444' })
      )
    ),
    svgNode('path', {
      class: 'jp-AgentWindow-gaugeDefault',
      ...arc,
      stroke: 'currentColor',
      'stroke-dasharray': '1.6 2.4'
    }),
    svgNode('path', {
      class: 'jp-AgentWindow-gaugeTrack',
      ...arc,
      stroke: 'currentColor'
    }),
    svgNode('path', {
      class: 'jp-AgentWindow-gaugeFill',
      ...arc,
      stroke: 'url(#st-gauge)',
      'stroke-dasharray': GAUGE_LENGTH,
      'stroke-dashoffset': GAUGE_LENGTH
    }),
    svgNode('line', {
      class: 'jp-AgentWindow-needle',
      x1: 12,
      y1: 15,
      x2: 12,
      y2: 8.5,
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round'
    }),
    svgNode('circle', { cx: 12, cy: 15, r: 1.6, fill: 'currentColor' })
  );
}
