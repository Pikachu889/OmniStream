export function deriveAccordionPanelState({ isOpen = false, reduceMotion = false } = {}) {
  const open = Boolean(isOpen);
  return {
    inert: !open,
    ariaHidden: !open,
    duration: reduceMotion ? 0 : 0.2,
    targetHeight: open ? 'auto' : 0,
    targetOpacity: open ? 1 : 0,
  };
}
