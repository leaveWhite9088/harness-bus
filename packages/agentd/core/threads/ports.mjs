const PORT_BASE = 19_100;
const BLOCK_SIZE = 10;
const MAX_BLOCKS = 1_000;

const ownerToSlot = new Map();
const usedSlots = new Set();

function blockOfSlot(slot) {
  const start = PORT_BASE + slot * BLOCK_SIZE;
  return { start, end: start + BLOCK_SIZE - 1, size: BLOCK_SIZE };
}

export function allocatePortBlock(roomKey, preferredStart = null) {
  const key = String(roomKey);
  if (ownerToSlot.has(key)) {
    return blockOfSlot(ownerToSlot.get(key));
  }
  if (Number.isInteger(preferredStart) && preferredStart >= PORT_BASE) {
    const offset = preferredStart - PORT_BASE;
    if (offset % BLOCK_SIZE === 0) {
      const slot = offset / BLOCK_SIZE;
      if (slot >= 0 && slot < MAX_BLOCKS && !usedSlots.has(slot)) {
        ownerToSlot.set(key, slot);
        usedSlots.add(slot);
        return blockOfSlot(slot);
      }
    }
  }
  for (let slot = 0; slot < MAX_BLOCKS; slot++) {
    if (!usedSlots.has(slot)) {
      ownerToSlot.set(key, slot);
      usedSlots.add(slot);
      return blockOfSlot(slot);
    }
  }
  throw new Error('独占端口段已耗尽（同时活跃隔离房间过多），请先收编或放弃闲置隔离房间');
}

export function releasePortBlock(roomKey) {
  const key = String(roomKey);
  const slot = ownerToSlot.get(key);
  if (slot === undefined) return false;
  ownerToSlot.delete(key);
  usedSlots.delete(slot);
  return true;
}

export function resetPortBlocksForTest() {
  ownerToSlot.clear();
  usedSlots.clear();
}
