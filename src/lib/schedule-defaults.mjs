export const DEFAULT_SCHEDULE = {
  mode: 'manual',
  timezone: 'Asia/Shanghai',
  preview_count: 3,
  // v0.9 全量扫描（full-scan）：每天定时一次兜底 + 手动触发。
  // 独立于 jobs 数组，避免改变 v0.1–v0.8 的三层任务契约；mode 仍默认 manual。
  full_scan: {
    enabled: true,
    trigger: 'daily',
    local_time: '04:10',
    shard_size: 20,
    concurrency: 1,
    lock_minutes: 30,
    budget: { max_pages: 200, max_minutes: 10, max_llm_calls: 0 },
  },
  jobs: [
    {
      id: 'incremental',
      tier: 'quick',
      trigger: 'on_change',
      debounce_minutes: 10,
      enabled: true,
      scope: 'dirty-pages',
      requires_llm: false,
      budget: { max_pages: 50, max_minutes: 5, max_llm_calls: 0 },
    },
    {
      id: 'nightly',
      tier: 'nightly',
      trigger: 'daily',
      local_time: '02:30',
      enabled: true,
      scope: 'deterministic-full',
      requires_llm: false,
      budget: { max_pages: 2000, max_minutes: 10, max_llm_calls: 0 },
    },
    {
      id: 'weekly',
      tier: 'deep',
      trigger: 'weekly',
      by_day: 'SUN',
      local_time: '03:30',
      enabled: false,
      scope: 'deep-semantic',
      requires_llm: true,
      budget: { max_pages: 100, max_minutes: 30, max_llm_calls: 100 },
    },
  ],
};
