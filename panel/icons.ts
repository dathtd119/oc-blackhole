/**
 * Inline SVG icons in the OpenSpec extension's style
 * (extensions/openspec-board/src/panel/button-icon.ts): 24x24 viewBox, outline
 * paths, stroke currentColor, stroke-width 1.8, round caps and joins.
 * Icons are decorative (aria-hidden); the owning control keeps its aria-label / title.
 */

const PATHS = {
    memory: "M12 3C7 3 3 4.8 3 7v10c0 2.2 4 4 9 4s9-1.8 9-4V7c0-2.2-4-4-9-4zM3 7c0 2.2 4 4 9 4s9-1.8 9-4M3 12c0 2.2 4 4 9 4s9-1.8 9-4",
    activity: "M22 12h-4l-3 9L9 3l-3 9H2",
    settings: "m9 3 6 0 1 4 4 1v8l-4 1-1 4H9l-1-4-4-1V8l4-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
    pin: "M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
    edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
    trash: "M4 7h16M10 4h4m4 3-1 13H7L6 7m4 4v5m4-5v5",
    restore: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5",
    check: "M20 6 9 17l-5-5",
    close: "M18 6 6 18M6 6l12 12",
    plus: "M12 5v14M5 12h14",
    user: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
    more: "M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z",
    up: "M12 19V5M5 12l7-7 7 7",
    down: "M12 5v14M19 12l-7 7-7-7",
    link: "m15 10 5 5-5 5M4 4v7a4 4 0 0 0 4 4h12",
    chevron: "m9 5 7 7-7 7",
    rows: "M3 6h18M3 12h18M3 18h18",
    refresh: "M20 11a8 8 0 1 1-2.4-5.7M20 4v5h-5",
    warning: "m12 3 10 18H2zM12 9v5M12 17v1",
} as const

export type IconName = keyof typeof PATHS

const SVG_NS = "http://www.w3.org/2000/svg"

export function icon(name: IconName, size = 14): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg")
    svg.setAttribute("viewBox", "0 0 24 24")
    svg.setAttribute("width", String(size))
    svg.setAttribute("height", String(size))
    svg.setAttribute("aria-hidden", "true")
    svg.setAttribute("focusable", "false")
    svg.setAttribute("fill", "none")
    svg.setAttribute("stroke", "currentColor")
    svg.setAttribute("stroke-width", "1.8")
    svg.setAttribute("stroke-linecap", "round")
    svg.setAttribute("stroke-linejoin", "round")
    svg.setAttribute("class", "bh-icon")
    const path = document.createElementNS(SVG_NS, "path")
    path.setAttribute("d", PATHS[name])
    svg.append(path)
    return svg
}

/** Prepend an icon to an SDK-mounted button (its label slot is text only). */
export function addButtonIcon(root: HTMLElement, name: IconName, size = 14): void {
    const button = root.querySelector("button")
    if (button) button.prepend(icon(name, size))
}
