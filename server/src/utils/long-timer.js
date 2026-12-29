/**
 * setTimeout chỉ nhận tối đa 2^31-1 ms (~24,8 ngày); dài hơn thì Node chạy NGAY.
 * Chia thành nhiều chặng và luôn tính lại theo giờ đích.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Chạy fn tại thời điểm `at` (ms epoch). Huỷ bằng clearTimerAt(handle). */
function setTimerAt(fn, at) {
  const handle = { id: null };
  const arm = () => {
    const left = Math.max(0, at - Date.now());
    handle.id = left > MAX_TIMEOUT_MS ? setTimeout(arm, MAX_TIMEOUT_MS) : setTimeout(fn, left);
  };
  arm();
  return handle;
}

function clearTimerAt(handle) {
  if (handle) clearTimeout(handle.id);
}

module.exports = { setTimerAt, clearTimerAt, MAX_TIMEOUT_MS };
