/**
 * 考试/练习计时器
 *   - 倒计时（考试）：durationMs 到期触发 onExpire（自动交卷）
 *   - 正计时（练习）：countUp=true，从 0 累加、不自动结束
 * onTick 回调统一传「剩余毫秒（倒计时）/ 已用毫秒（正计时）」。
 *
 * 后台节流（L-14）：浏览器把后台标签页的 setInterval 压到约 1 分钟一次，
 * 到期只能用「下一次 tick」发现 → 自动交卷最多迟到一分钟。
 * 因此提供 catchUp()：页面重新可见时立刻按 Date.now() 续算并补发到期，
 * onExpire 收到的 reason='catch-up' 让界面可以说明「是在后台期间到期」。
 * 计时本身一直按真实时间差累加，不依赖 tick 次数，所以补算不会丢秒。
 */
(function (global) {
  'use strict';
  const QB = (global.QB = global.QB || {});

  /**
   * @param {Object} opts { durationMs, countUp, onTick(ms), onExpire({reason}) }
   */
  QB.createExamTimer = function createExamTimer(opts) {
    opts = opts || {};
    const countUp = !!opts.countUp;
    let durationMs = opts.durationMs || 0;
    let elapsed = 0;
    let timerId = null;
    let lastTs = 0;
    let running = false;

    /** 按真实时间差续算；到期则停表并回报 reason（'tick' 正常、'catch-up' 后台补算） */
    function advance(reason) {
      const now = Date.now();
      // Q-L11：系统时钟回拨会让差值为负（已用时长倒退、倒计时反而变长）。时间不会倒流，
      // 负增量按 0 处理并重置基准，避免一次回拨把已累计的时长抹掉。
      const delta = now - lastTs;
      if (delta > 0) elapsed += delta;
      lastTs = now;
      if (!countUp && elapsed >= durationMs) {
        elapsed = durationMs;
        stop();
        if (opts.onTick) opts.onTick(0);
        if (opts.onExpire) opts.onExpire({ reason: reason });
        return true;
      }
      if (opts.onTick) opts.onTick(countUp ? elapsed : durationMs - elapsed);
      return false;
    }

    function tick() {
      advance('tick');
    }

    function start() {
      if (running) return;
      if (!countUp && elapsed >= durationMs) return;
      running = true;
      lastTs = Date.now();
      timerId = setInterval(tick, 1000);
    }

    function stop() {
      running = false;
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    return {
      start,
      stop,
      /** 页面重新可见/获得焦点时调用：立刻续算，必要时补发到期。返回是否已到期 */
      catchUp: () => (running ? advance('catch-up') : false),
      isRunning: () => running,
      getRemaining: () => (countUp ? 0 : Math.max(0, durationMs - elapsed)),
      getElapsed: () => elapsed,
      setDuration(ms) { durationMs = ms; elapsed = 0; }
    };
  };
})(window);