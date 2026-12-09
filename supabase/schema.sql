-- 日文單字練習 App：Supabase 資料表與 Row Level Security
-- 用法：Supabase 後台 → SQL Editor → New query → 貼上整份 → Run（可重複執行）
--
-- 設計：
--   每個資料表都存「整筆資料」在 data (jsonb)，另外拉出同步需要的欄位。
--   主鍵是 (user_id, id)：不同使用者匯入同一個單字會得到相同的決定性 id，不能互相衝突。
--   synced_at 由伺服器在寫入時設定，App 用它當「上次同步到哪裡」的游標（不受各裝置時鐘誤差影響）。
--   lww_guard trigger：較舊的 updated_at 不會覆蓋較新的資料（Last-Write-Wins）；作答紀錄只新增不修改。

create or replace function public.lww_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if tg_table_name = 'review_logs' then
      return null; -- 作答紀錄只新增不修改
    end if;
    if new.updated_at < old.updated_at then
      return null; -- 較舊的寫入不覆蓋較新的
    end if;
  end if;
  new.synced_at := clock_timestamp();
  return new;
end $$;

do $$
declare
  t text;
begin
  foreach t in array array['decks', 'words', 'deck_entries', 'cards', 'review_logs', 'settings'] loop
    execute format($f$
      create table if not exists public.%1$I (
        user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
        id         text        not null,
        data       jsonb       not null,
        updated_at timestamptz not null,
        deleted    boolean     not null default false,
        synced_at  timestamptz not null default clock_timestamp(),
        primary key (user_id, id)
      );
      create index if not exists %1$s_sync_idx on public.%1$I (user_id, synced_at);

      alter table public.%1$I enable row level security;

      drop policy if exists "own rows select" on public.%1$I;
      drop policy if exists "own rows insert" on public.%1$I;
      drop policy if exists "own rows update" on public.%1$I;
      create policy "own rows select" on public.%1$I for select using (auth.uid() = user_id);
      create policy "own rows insert" on public.%1$I for insert with check (auth.uid() = user_id);
      create policy "own rows update" on public.%1$I for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
      -- 不開放 delete：App 一律用軟刪除（deleted = true）同步到其他裝置

      -- 新版 Supabase 專案的新資料表預設不開放給 Data API，要明確授權給登入的使用者；未登入（anon）一律不給
      grant select, insert, update on public.%1$I to authenticated;
      revoke all on public.%1$I from anon;

      drop trigger if exists %1$s_lww on public.%1$I;
      create trigger %1$s_lww before insert or update on public.%1$I
        for each row execute function public.lww_guard();
    $f$, t);
  end loop;
end $$;

-- 防暫停排程（.github/workflows/keepalive.yml）用：未登入也能呼叫的最小查詢，不碰任何使用者資料。
-- 被 RLS 擋下的請求（permission denied）不會讓 Supabase 認定專案「有在使用」，所以要一個真的會成功、而且真的讀到資料表的查詢。
-- keepalive_pings 只有一列（id = 1），未登入只能讀、不能寫；last_ping 是建立時間，不會隨每次 ping 更新。
create table if not exists public.keepalive_pings (
  id        int         primary key check (id = 1),
  last_ping timestamptz not null default now()
);
insert into public.keepalive_pings (id) values (1) on conflict (id) do nothing;
alter table public.keepalive_pings enable row level security;
drop policy if exists "keepalive read" on public.keepalive_pings;
create policy "keepalive read" on public.keepalive_pings for select to anon, authenticated using (id = 1);
revoke all on public.keepalive_pings from anon, authenticated;
grant select on public.keepalive_pings to anon, authenticated;

-- 回傳資料庫的現在時間（讀到 keepalive_pings 才有值），排程 log 看得出這次查詢真的到了資料庫
create or replace function public.keepalive() returns timestamptz
language sql volatile security invoker set search_path = '' as $$
  select now() from public.keepalive_pings where id = 1
$$;
revoke all on function public.keepalive() from public;
grant execute on function public.keepalive() to anon, authenticated;
