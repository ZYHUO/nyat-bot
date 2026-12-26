-- 0140: daily_stats 的当日活跃用户并集。
--
-- 旧实现 flush 用 MAX(active_users, excluded.active_users) 冒充“并集” ——
-- 上午 3 人、下午换一批 4 人，MAX 得 4，真实并集是 7。这里按
-- (chat_id, date, uid) 持久化用户集合，flush 时 active_users = COUNT(*)，
-- 多次 flush 之间也能得到真正的当日并集。
CREATE TABLE IF NOT EXISTS daily_stats_active_users (
  chat_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  uid INTEGER NOT NULL,
  PRIMARY KEY(chat_id, date, uid)
);

CREATE INDEX IF NOT EXISTS idx_daily_stats_active_users_date
  ON daily_stats_active_users(date);
