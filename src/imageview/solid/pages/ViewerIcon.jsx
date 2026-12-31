// The viewer renders inside Solid's shadow root, independent of the React shell.
const paths = {
  edit: 'M15 5l4 4M4 16L17 3a2.8 2.8 0 0 1 4 4L8 20l-5 1zM13 21h8',
  save: 'M4 3h12l5 5v13H3V3h1zM7 3v6h9V3M7 21v-8h10v8',
  undo: 'M9 5L3 11l6 6M3 11h10a8 8 0 0 1 8 8',
  redo: 'M15 5l6 6-6 6M21 11H11a8 8 0 0 0-8 8',
  previous: 'M15 4l-8 8 8 8',
  next: 'M9 4l8 8-8 8',
  previousIssue: 'M12 5l-7 7 7 7M20 5l-7 7 7 7',
  nextIssue: 'M4 5l7 7-7 7M12 5l7 7-7 7',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  issues: 'M21 11a9 9 0 0 1-9 9 9 9 0 0 1-4-.9L3 21l1.6-4.8A9 9 0 1 1 21 11ZM12 6.8v5M12 15h.01',
  fit: 'M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5M7 8h10v8H7z',
  zoomIn: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6M7 10h6M10 7v6',
  zoomOut: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6M7 10h6',
  collapse: 'M4 5h16M4 19h16M12 10h8M12 14h8M4 9l4 3-4 3z',
  resolved: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  resolvedHidden: 'M3 3l18 18M9 3.5a9 9 0 0 1 11.5 11.5M18.4 18.4A9 9 0 0 1 5.6 5.6M8 12l3 3 1-1M14.5 11L16 9',
  panel: 'M3 3h18v18H3zM14 3v18M17 7h1M17 10h1',
  visible: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hidden: 'M3 3l18 18M10 5.2Q17 4 22 12a19 19 0 0 1-3 3.8M6.2 7Q3.8 9 2 12q6.3 10.2 14 6M9.9 9.9A3 3 0 0 0 14 14',
}

export default function ViewerIcon(props) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"
      stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d={paths[props.name]} />
    </svg>
  )
}
