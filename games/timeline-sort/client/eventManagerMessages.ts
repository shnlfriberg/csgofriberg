const words = {
  playableCount: ['正式题库可抽取 {{total}} 张事件卡', 'Published cards available to draw: {{total}}', '出題可能な公開イベントカード {{total}} 枚'],
  remove: ['删除', 'Delete', '削除'],
  conflict: ["题库已被其他管理员更新。请核对最新事件后再提交。", "Another administrator updated the catalog. Review the current event before saving.", "別の管理者が問題集を更新しました。最新のイベントを確認してから保存してください。"],
  unavailable: ["这项修改会导致部分玩法无法组成题组。请先补足相应重要度和日期间隔的事件。", "Some game settings would have too few eligible events. Add events with the required importance and date spacing first.", "一部の設定で出題できなくなります。必要な重要度と日付間隔を満たすイベントを先に追加してください。"],
  deleteTitle: ["删除这条题库事件？", "Delete this event from the catalog?", "このイベントを問題集から削除しますか？"],
  deleteConfirm: ["确认删除", "Confirm deletion", "削除を確定"],
  deleted: ["已删除事件。", "Event deleted.", "イベントを削除しました。"],
  invalidPrompt: ["请填全双语题面并移除直接透露答案的年份。同名赛事可在赛事名后写「（2017 届）」和「(2017 edition)」。", "Enter both prompts and remove bare answer years. To distinguish editions, add “（2017 届）” and “(2017 edition)” after the tournament name.", "両言語の問題文を入力し、解答となる年は削除してください。同名大会は大会名の後に「（2017 届）」「(2017 edition)」と記入して区別できます。"],
  saved: ["已保存事件修改。", "Event changes saved.", "イベントの変更を保存しました。"],
  date: ["排序日期", "Sort date", "並べ替えの日付"],
  event: ["事件", "Event", "イベント"],
  source: ["来源报道", "Source article", "出典記事"],
  importance: ["重要度", "Importance", "重要度"],
  ungraded: ["未分级", "Ungraded", "未分類"],
  status: ["状态", "Status", "状態"],
  enabled: ["已启用", "Enabled", "有効"],
  disabled: ["已停用", "Disabled", "無効"],
  deactivated: ["已停用事件。", "Event disabled.", "イベントを無効にしました。"],
  activated: ["已启用事件。", "Event enabled.", "イベントを有効にしました。"],
  refresh: ["刷新列表", "Refresh list", "一覧を更新"],
  search: ["搜索题面或事件 ID", "Search prompts or event IDs", "問題文またはイベントIDで検索"],
  allImportance: ["全部重要度", "All importance levels", "すべての重要度"],
  allStatus: ["全部状态", "All statuses", "すべての状態"],
  notLoaded: ["事件列表尚未载入", "Event list unavailable", "イベント一覧を読み込めませんでした"],
  noResults: ["没有符合条件的事件", "No matching events", "条件に一致するイベントはありません"],
  editTitle: ["编辑题库事件", "Edit catalog event", "イベントを編集"],
  promptCN: ["中文题面", "Chinese prompt", "中国語の問題文"],
  promptEN: ["英文题面", "English prompt", "英語の問題文"],
  eventImportance: ["事件重要度", "Event importance", "イベントの重要度"],
  retryVersion: ["重新读取最新版本", "Reload the latest version", "最新バージョンを再読み込み"],
  currentVersion: ["当前版本", "Current version", "現在のバージョン"],
  reedit: ["以当前版本重新编辑", "Edit the current version", "現在のバージョンで編集を再開"],
  outOfList: ["此事件已移出当前列表。可以关闭窗口并重新查找。", "This event is no longer in the current list. Close this window to search again.", "このイベントは現在の一覧から外れました。ウィンドウを閉じて検索し直してください。"],
  save: ["保存修改", "Save changes", "変更を保存"],
} as const;

function translation(column: 0 | 1 | 2) {
  return Object.fromEntries(Object.entries(words).map(([key, labels]) => [key, labels[column]]));
}

export const eventManagerMessages = { zh: translation(0), en: translation(1), ja: translation(2) };
