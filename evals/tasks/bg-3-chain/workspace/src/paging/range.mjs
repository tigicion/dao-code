// 计算分页范围
export function pageCount(total, size) {
  return Math.floor(total / size);
}

export function sliceBounds(page, size) {
  const start = (page - 1) * size;
  return [start, start + size];
}
