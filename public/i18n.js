export const LOCALE_STORAGE_KEY = "ac.locale";

export const SUPPORTED_LOCALES = [
  { code: "en", label: "English" },
  { code: "zh-CN", label: "简体中文" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
];

const SUPPORTED_CODE_SET = new Set(SUPPORTED_LOCALES.map((item) => item.code));

export function normalizeLocale(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (SUPPORTED_CODE_SET.has(value)) return value;
  const lower = value.toLowerCase();
  if (lower.startsWith("zh-hant") || lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo") {
    return "zh-TW";
  }
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("ko")) return "ko";
  if (lower.startsWith("en")) return "en";
  return "";
}

export function detectInitialLocale(storage = typeof localStorage !== "undefined" ? localStorage : null) {
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const fromUrl = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
      if (fromUrl) return fromUrl;
    }
  } catch {}
  try {
    const saved = normalizeLocale(storage?.getItem?.(LOCALE_STORAGE_KEY));
    if (saved) return saved;
  } catch {}
  try {
    const navLang = typeof navigator !== "undefined" ? navigator.language || navigator.languages?.[0] : "";
    const detected = normalizeLocale(navLang);
    if (detected) return detected;
  } catch {}
  return "en";
}

// Keyed by exact Simplified Chinese source text so existing templates work without invasive rewrites.
const DICTIONARY = {
  "展示方式": {"en": "Display", "zh-TW": "展示方式", "ja": "表示方法", "ko": "표시 방식"},
  "智能体筛选": {"en": "Agent filter", "zh-TW": "智慧體篩選", "ja": "エージェント絞り込み", "ko": "에이전트 필터"},
  "搜索会话": {"en": "Search conversations", "zh-TW": "搜尋對話", "ja": "会話を検索", "ko": "대화 검색"},
  "会话列表展示": {"en": "Conversation list display", "zh-TW": "對話列表展示", "ja": "会話一覧の表示", "ko": "대화 목록 표시"},
  "会话列表展示与筛选": {"en": "Conversation display and filters", "zh-TW": "對話展示與篩選", "ja": "会話の表示と絞り込み", "ko": "대화 표시 및 필터"},
  "最近任务": {"en": "Recent tasks", "zh-TW": "最近任務", "ja": "最近のタスク", "ko": "최근 작업"},
  "最近工作": {"en": "Recent activity", "zh-TW": "最近工作", "ja": "最近の作業", "ko": "최근 활동"},
  "最近完成": {"en": "Recently completed", "zh-TW": "最近完成", "ja": "最近完了", "ko": "최근 완료"},
  "最近任务排序": {"en": "Recent task order", "zh-TW": "最近任務排序", "ja": "最近のタスクの並び順", "ko": "최근 작업 정렬"},
  "跨项目查看最近工作与完成的任务，项目胶囊标明归属": {"en": "See recent activity and completed tasks across projects, with project labels.", "zh-TW": "跨專案查看最近工作與完成的任務，專案標籤標明歸屬", "ja": "プロジェクトのラベル付きで最近の作業と完了したタスクを横断表示", "ko": "프로젝트 라벨로 구분하여 최근 활동과 완료된 작업을 표시합니다"},
  "显示当前已结束的会话，按最近更新时间排列": {"en": "Finished conversations, sorted by latest update.", "zh-TW": "顯示目前已結束的對話，按最近更新時間排列", "ja": "終了した会話を最終更新順に表示", "ko": "종료된 대화를 최근 업데이트 순서로 표시합니다"},
  "跨项目按最近更新时间排列，工作中与刚完成的任务都在这里": {"en": "Tasks across projects, sorted by latest update, including ongoing and finished work.", "zh-TW": "跨專案按最近更新時間排列，工作中與剛完成的任務都在這裡", "ja": "進行中と完了したタスクをプロジェクト横断で最終更新順に表示", "ko": "진행 중이거나 완료된 작업을 프로젝트 전체에서 최근 업데이트 순서로 표시합니다"},
  "暂无匹配的已结束任务": {"en": "No matching completed tasks", "zh-TW": "暫無符合的已結束任務", "ja": "一致する完了タスクはありません", "ko": "일치하는 완료된 작업이 없습니다"},
  "暂无匹配的最近任务": {"en": "No matching recent tasks", "zh-TW": "暫無符合的最近任務", "ja": "一致する最近のタスクはありません", "ko": "일치하는 최근 작업이 없습니다"},
  "暂无可用的 Agent": {"en": "No available Agents", "zh-TW": "暫無可用的 Agent", "ja": "利用可能なエージェントがありません", "ko": "사용 가능한 에이전트가 없습니다"},
  "正在读取图片…": {"en": "Reading image…", "zh-TW": "正在讀取圖片…", "ja": "画像を読み込み中…", "ko": "이미지를 읽는 중…"},
  "压缩预览": {"en": "Compressed preview", "zh-TW": "壓縮預覽", "ja": "圧縮プレビュー", "ko": "압축 미리보기"},
  "切换原视频": {"en": "Switch to original video", "zh-TW": "切換原影片", "ja": "元の動画に切替", "ko": "원본 동영상으로 전환"},
  "下载压缩版": {"en": "Download compressed", "zh-TW": "下載壓縮版", "ja": "圧縮版をダウンロード", "ko": "압축본 다운로드"},
    "允许编辑项目文件": {"en": "Allow project file edits", "zh-TW": "允許編輯專案檔案", "ja": "プロジェクトファイルの編集を許可", "ko": "프로젝트 파일 편집 허용"},
  "仅限在授权项目内新建或精确替换文本代码（单批原子提交，自动拦截 .env、.git 与密钥文件），无需开放任意系统命令。": {"en": "Only create or apply exact text edits inside authorized projects (atomic batches; blocks .env, .git, and credential files) without enabling arbitrary system commands.", "zh-TW": "僅限在授權專案內新建或精確替換文字程式碼（單批原子提交，自動攔截 .env、.git 與金鑰檔案），無需開放任意系統命令。", "ja": "認可されたプロジェクト内でのテキスト作成・厳密置換のみを許可します（アトミック一括適用、.env・.git・認証情報ファイルを自動ブロック）。任意のシステムコマンドを開放する必要はありません。", "ko": "승인된 프로젝트 내에서만 텍스트 파일 생성 및 정확한 치환을 허용합니다(원자적 일괄 적용, .env·.git·자격 증명 파일 자동 차단). 임의의 시스템 명령을 허용할 필요가 없습니다."},
  "问{name}：等你拍板的是哪一步？或者说‘分配任务…’": { en: "Ask about {name}: which decision is waiting? Or say “dispatch…”", "zh-TW": "問{name}：等你決定的是哪一步？或說「分配任务…」", "ja": "{name}について：どの判断待ち？または「割り当て…」", "ko": "{name}: 어떤 결정을 기다리나요? 또는 ‘배정…’" },
  "问{name}：这轮收菜的依据是什么？或者说‘分配任务…’": { en: "Ask about {name}: what is ready for review? Or say “dispatch…”", "zh-TW": "問{name}：這輪收菜的依據是什麼？或說「分配任务…」", "ja": "{name}について：今回の収穫の根拠は？または「割り当て…」", "ko": "{name}: 이번 결과의 근거는? 또는 ‘배정…’" },
  "问{name}：上次停在哪？或者说‘分配任务…’": { en: "Ask about {name}: where did it stop? Or say “dispatch…”", "zh-TW": "問{name}：上次停在哪？或說「分配任务…」", "ja": "{name}について：前回はどこまで？または「割り当て…」", "ko": "{name}: 지난번 어디서 멈췄나요? 또는 ‘배정…’" },
  "{name}上次停下还没收尾，接着做还是先搁着？": { en: "{name} has unfinished work. Continue or park it?", "zh-TW": "{name}上次停下還沒收尾，接著做還是先擱著？", "ja": "{name}の作業が未完了です。続けますか、保留しますか？", "ko": "{name}의 작업이 미완료입니다. 계속할까요, 보류할까요?" },
  "园区工单": { en: "Park tasks", "zh-TW": "園區工單", "ja": "パークのタスク", "ko": "단지 작업" },
  "工作区任务": { en: "Park tasks", "zh-TW": "園區任務", "ja": "パークのタスク", "ko": "단지 작업" },
  "等你": { en: "Waiting", "zh-TW": "等你", "ja": "返答待ち", "ko": "응답 대기" },
  "收菜": { en: "Harvest", "zh-TW": "收菜", "ja": "収穫", "ko": "결과 수확" },
  "烂尾": { en: "Unfinished", "zh-TW": "爛尾", "ja": "未完了", "ko": "미완료" },
  "更多": { en: "More", "zh-TW": "更多", "ja": "その他", "ko": "더 보기" },
  "小精灵记忆": { en: "Sprite memory", "zh-TW": "小精靈記憶", "ja": "スプライトのメモリ", "ko": "스프라이트 기억" },
  "查看别名": { en: "View aliases", "zh-TW": "查看別名", "ja": "別名を見る", "ko": "별칭 보기" },
  "一键清空": { en: "Clear memory", "zh-TW": "一鍵清空", "ja": "すべて消去", "ko": "모두 비우기" },
  "暂无别名": { en: "No aliases yet", "zh-TW": "暫無別名", "ja": "別名はありません", "ko": "별칭 없음" },
  "续做语": { en: "Continuation message", "zh-TW": "續做語", "ja": "再開メッセージ", "ko": "계속할 메시지" },
  "发送续做": { en: "Send continuation", "zh-TW": "傳送續做", "ja": "再開指示を送信", "ko": "계속 메시지 전송" },
  "续做": { en: "Continue", "zh-TW": "續做", "ja": "再開", "ko": "작업 계속" },
  "稍后": { en: "Later", "zh-TW": "稍後", "ja": "後で", "ko": "나중에" },
  "好，记为完成": { en: "Got it, marked done", "zh-TW": "好，記為完成", "ja": "完了にしました", "ko": "완료로 기록했습니다" },
  "先搁着，有新动静再说": { en: "Parked until something changes", "zh-TW": "先擱著，有新動靜再說", "ja": "変更があるまで保留", "ko": "새 소식이 있을 때까지 보류" },
  "明早 8 点再提醒你": { en: "I'll remind you at 8 AM tomorrow", "zh-TW": "明早 8 點再提醒你", "ja": "明朝8時に通知します", "ko": "내일 아침 8시에 알려드릴게요" },
  "这条以后不再提醒": { en: "Won't remind you about this again", "zh-TW": "這條以後不再提醒", "ja": "今後この件は通知しない", "ko": "이 항목은 다시 알리지 않기" },
  "已发回原工位接着做": { en: "Sent back to the original thread", "zh-TW": "已發回原工位接著做", "ja": "元の作業場所に再開指示を送信しました", "ko": "원래 작업 공간으로 계속 지시를 보냈습니다" },
  "搁置": { en: "Park", "zh-TW": "擱置", "ja": "保留", "ko": "보류" },
  "完成": { en: "Done", "zh-TW": "完成", "ja": "完了", "ko": "완료" },
  "不用提醒": { en: "Dismiss", "zh-TW": "不用提醒", "ja": "通知不要", "ko": "알림 끄기" },
  "下一站": { en: "Next stop", "zh-TW": "下一站", "ja": "次へ", "ko": "다음" },
  "跳过": { en: "Skip", "zh-TW": "跳過", "ja": "スキップ", "ko": "건너뛰기" },
  "结束": { en: "End", "zh-TW": "結束", "ja": "終了", "ko": "종료" },
  "修改": { en: "Edit", "zh-TW": "修改", "ja": "編集", "ko": "수정" },
  "原工位": { en: "existing station", "zh-TW": "原工位", "ja": "既存の作業場所", "ko": "기존 작업 공간" },
  "新工位": { en: "new station", "zh-TW": "新工位", "ja": "新しい作業場所", "ko": "새 작업 공간" },
  "未指定项目": { en: "unspecified line", "zh-TW": "未指定產線", "ja": "ライン未指定", "ko": "지정되지 않은 라인" },
  "归档历史": { en: "Archive history", "zh-TW": "封存歷史", "ja": "履歴をアーカイブ", "ko": "기록 보관" },
  "去看看": { en: "Take a look", "zh-TW": "去看看", "ja": "確認する", "ko": "확인하기" },
  "{name}还在等你拍板，先给它一句话？": { en: "{name} is waiting for your decision. Take a look first?", "zh-TW": "{name}還在等你決定，先給它一句話？", "ja": "{name}が判断を待っています。返答しますか？", "ko": "{name}이 결정을 기다립니다. 한마디 전할까요?" },
  "{name}有菜可收，先验一下这轮产出？": { en: "{name} has output ready. Review this round first?", "zh-TW": "{name}有菜可收，先驗一下這輪產出？", "ja": "{name}の成果をレビューしますか？", "ko": "{name}의 결과가 나왔습니다. 검토할까요?" },
  "园子很太平，最久没动的是{name}，去看看？": { en: "The park is quiet. {name} has been idle the longest. Take a look?", "zh-TW": "園子很太平，最久沒動的是{name}，去看看？", "ja": "パークは静かです。最も長く停止中の{name}を見ますか？", "ko": "단지가 조용합니다. 가장 오래 멈춘 {name}을 확인할까요?" },
  "工作区暂时没有工单，等项目有动静我再报。": { en: "No work orders in the park. I will report when a line changes.", "zh-TW": "園區暫時沒有工單，等產線有動靜我再報。", "ja": "パークにタスクはありません。ラインに動きがあれば報告します。", "ko": "단지에 작업이 없습니다. 라인에 변화가 생기면 알려드릴게요." },
  "{count} 名 AI 员工正在运转": { en: "{count} AI workers are active", "zh-TW": "{count} 名 AI 員工正在運轉", "ja": "{count}人のAIスタッフが稼働中", "ko": "AI 직원 {count}명 가동 중" },
  "问答请求失败（{status}）": { en: "Question request failed ({status})", "zh-TW": "問答請求失敗（{status}）", "ja": "質問リクエスト失敗（{status}）", "ko": "질문 요청 실패 ({status})" },
  "没有收到回答，请重试。": { en: "No answer received. Please retry.", "zh-TW": "沒有收到回答，請重試。", "ja": "回答がありません。再試行してください。", "ko": "답변이 없습니다. 다시 시도하세요." },
  "问{name}：做到哪了？卡在哪？或者说‘分配任务…’": { en: "Ask about {name}: progress or blockers? Or say “dispatch…”", "zh-TW": "問{name}：做到哪了？卡在哪？或說「分配任务…」", "ja": "{name}について：進捗や問題は？または「割り当て…」", "ko": "{name}: 진행 상황이나 막힌 점은? 또는 ‘배정…’" },
  "问我任何项目的进度，或者说‘分配任务…’": { en: "Ask about any production line, or say “dispatch…”", "zh-TW": "問我任何產線的進度，或說「分配任务…」", "ja": "ラインの進捗を質問、または「割り当て…」", "ko": "라인 진행 상황을 묻거나 ‘배정…’이라고 하세요" },
  "做到哪了": { en: "How far along is it?", "zh-TW": "做到哪了", "ja": "進捗は？", "ko": "어디까지 했나요" },
  "卡在哪": { en: "What is blocking it?", "zh-TW": "卡在哪", "ja": "何が問題？", "ko": "어디서 막혔나요" },
  "接着做": { en: "Continue from where it stopped", "zh-TW": "接著做", "ja": "続ける", "ko": "계속하기" },
  "历史": { en: "History", "zh-TW": "歷史", "ja": "履歴", "ko": "기록" },
  "去拍板": { en: "Show pending decisions", "zh-TW": "去決定", "ja": "判断待ちを見る", "ko": "결정 대기 보기" },
  "去收菜": { en: "Show harvests", "zh-TW": "去收菜", "ja": "成果を見る", "ko": "결과 확인" },
  "我忘了什么": { en: "What did I forget?", "zh-TW": "我忘了什麼", "ja": "忘れていることは？", "ko": "잊은 일이 있나요" },
  "汇报进展": { en: "Report progress", "zh-TW": "彙報進展", "ja": "進捗を報告", "ko": "진행 상황 보고" },
  "我理解为：让 {agent} 在 {topic}（{station}）做 {task}，这样派吗？": { en: "My understanding: have {agent} work on {task} in {topic} ({station}). Dispatch?", "zh-TW": "我理解為：讓 {agent} 在 {topic}（{station}）做 {task}，這樣派嗎？", "ja": "{agent}に{topic}（{station}）で{task}を依頼しますか？", "ko": "{agent}에게 {topic}({station})에서 {task}를 맡길까요?" },
  "正在收听语音，也可随时打字发送…": { en: "Listening. You can also type a message…", "zh-TW": "正在收聽語音，也可隨時打字傳送…", "ja": "音声を聞いています。文字入力も可能です…", "ko": "음성을 듣고 있습니다. 언제든 입력해 전송할 수 있습니다…" },
  "说「确认」执行，或输入新指令…": { en: "Say “confirm” to proceed, or enter a new instruction…", "zh-TW": "說「確認」執行，或輸入新指令…", "ja": "「確認」と言うか、新しい指示を入力…", "ko": "‘확인’이라고 말하거나 새 지시를 입력하세요…" },
  "问答暂时不可用：{error}": { en: "Questions are unavailable: {error}", "zh-TW": "問答暫時無法使用：{error}", "ja": "質問は一時利用不可：{error}", "ko": "질문 기능을 사용할 수 없습니다: {error}" },
  "巡园暂时不可用：{error}": { en: "Tour is unavailable: {error}", "zh-TW": "巡園暫時無法使用：{error}", "ja": "巡回は一時利用不可：{error}", "ko": "순찰 기능을 사용할 수 없습니다: {error}" },
  "接着上次停下的地方继续：{line}": { en: "Continue from where you stopped: {line}", "zh-TW": "接著上次停下的地方繼續：{line}", "ja": "前回の続きから再開：{line}", "ko": "지난번 멈춘 곳부터 계속: {line}" },
  "有 {count} 筐可收（依据：{evidence}）": { en: "{count} harvests ready (evidence: {evidence})", "zh-TW": "有 {count} 筐可收（依據：{evidence}）", "ja": "収穫可能：{count}件（根拠：{evidence}）", "ko": "수확할 결과 {count}개 (근거: {evidence})" },
  "看阶段快能收菜了（推测）": { en: "Looks almost ready to harvest based on its stage (inferred)", "zh-TW": "看階段快能收菜了（推測）", "ja": "まもなく収穫できそうです（推測）", "ko": "곧 결과가 나올 것 같습니다 (추정)" },
  "跑完一轮，等你收菜": { en: "Finished a round, awaiting your review", "zh-TW": "跑完一輪，等你收菜", "ja": "一巡完了、レビュー待ち", "ko": "한 차례 완료, 검토 대기" },
  "工单": { en: "Task", "zh-TW": "工單", "ja": "タスク", "ko": "작업" },
  "任务": { en: "Task", "zh-TW": "任務", "ja": "タスク", "ko": "작업" },
  "目标": { en: "Goal", "zh-TW": "目標", "ja": "目標", "ko": "목표" },
  "还没定验收标准": { en: "No acceptance criteria yet", "zh-TW": "還沒定驗收標準", "ja": "受け入れ基準は未設定", "ko": "완료 기준 미설정" },
  "重试": { en: "Retry", "zh-TW": "重試", "ja": "再試行", "ko": "다시 시도" },
  "钉成工单": { en: "Pin as task", "zh-TW": "釘成工單", "ja": "タスクに固定", "ko": "작업으로 고정" },
  "钉成任务": { en: "Pin as task", "zh-TW": "釘成任務", "ja": "タスクに固定", "ko": "작업으로 고정" },
  "放弃工单": { en: "Drop task", "zh-TW": "放棄工單", "ja": "タスクを中止", "ko": "작업 포기" },
  "放弃任务": { en: "Drop task", "zh-TW": "放棄任務", "ja": "タスクを中止", "ko": "작업 포기" },
  "已重新唤起定时任务": { en: "Scheduled task started again", "zh-TW": "已重新喚起排程任務", "ja": "定期タスクを再起動しました", "ko": "예약 작업을 다시 시작했습니다" },
  "工单已放弃": { en: "Task dropped", "zh-TW": "工單已放棄", "ja": "タスクを中止しました", "ko": "작업을 포기했습니다" },
  "任务已放弃": { en: "Task dropped", "zh-TW": "任務已放棄", "ja": "タスクを中止しました", "ko": "작업을 포기했습니다" },
  "已钉成工单：{title}": { en: "Pinned as task: {title}", "zh-TW": "已釘成工單：{title}", "ja": "タスクに固定：{title}", "ko": "작업으로 고정됨: {title}" },
  "已钉成任务：{title}": { en: "Pinned as task: {title}", "zh-TW": "已釘成任務：{title}", "ja": "タスクに固定：{title}", "ko": "작업으로 고정됨: {title}" },
  "验收标准 {count} 条": { en: "{count} acceptance criteria", "zh-TW": "驗收標準 {count} 條", "ja": "受け入れ基準 {count}件", "ko": "완료 기준 {count}개" },
  "还没有工单。在会话顶栏「更多」里点「钉成工单」，或在提醒卡上点「钉成工单」。": { en: "No tasks yet. Use “Pin as task” in the thread's More menu or on a reminder card.", "zh-TW": "還沒有工單。在會話頂欄「更多」裡點「釘成工單」，或在提醒卡上點「釘成工單」。", "ja": "タスクはありません。セッションの「その他」または通知カードで「タスクに固定」を選択してください。", "ko": "작업이 없습니다. 세션 상단 ‘더 보기’나 알림 카드에서 ‘작업으로 고정’을 누르세요." },
  "还没有任务。在会话顶栏「更多」里点「钉成任务」。": { en: "No tasks yet. Use “Pin as task” in the thread's More menu.", "zh-TW": "還沒有任務。在會話頂欄「更多」裡點「釘成任務」。", "ja": "タスクはありません。セッションの「その他」で「タスクに固定」を選択してください。", "ko": "작업이 없습니다. 세션 상단 ‘더 보기’에서 ‘작업으로 고정’을 누르세요." },
  "还没有任务。在会话顶栏「更多」里点「钉成任务」，或在提醒卡上点「钉成任务」。": { en: "No tasks yet. Use “Pin as task” in the thread's More menu or on a reminder card.", "zh-TW": "還沒有任務。在會話頂欄「更多」裡點「釘成任務」，或在提醒卡上點「釘成任務」。", "ja": "タスクはありません。セッションの「その他」または通知カードで「タスクに固定」を選択してください。", "ko": "작업이 없습니다. 세션 상단 ‘더 보기’나 알림 카드에서 ‘작업으로 고정’을 누르세요." },
  "还没有工单。": { en: "No tasks yet.", "zh-TW": "還沒有工單。", "ja": "タスクはありません。", "ko": "아직 작업이 없습니다." },
  "还没有任务。": { en: "No tasks yet.", "zh-TW": "還沒有任務。", "ja": "タスクはありません。", "ko": "아직 작업이 없습니다." },
  "打开：{title}": { en: "Open: {title}", "zh-TW": "開啟：{title}", "ja": "開く：{title}", "ko": "열기: {title}" },
  "改验收：{title}": { en: "Edit criteria: {title}", "zh-TW": "改驗收：{title}", "ja": "基準を編集：{title}", "ko": "기준 수정: {title}" },
  "共 {count} 张进行中的工单：": { en: "{count} open tasks:", "zh-TW": "共 {count} 張進行中的工單：", "ja": "進行中のタスク {count}件：", "ko": "진행 중인 작업 {count}개:" },
  "共 {count} 项进行中的任务：": { en: "{count} open tasks:", "zh-TW": "共 {count} 項進行中的任務：", "ja": "進行中のタスク {count}件：", "ko": "진행 중인 작업 {count}개:" },
  "共有 {count} 张工单，第一张：{line}": { en: "{count} tasks. First: {line}", "zh-TW": "共有 {count} 張工單，第一張：{line}", "ja": "タスクは{count}件。最初：{line}", "ko": "작업 {count}개. 첫 번째: {line}" },
  "共有 {count} 项任务，第一项：{line}": { en: "{count} tasks. First: {line}", "zh-TW": "共有 {count} 項任務，第一項：{line}", "ja": "タスクは{count}件。最初：{line}", "ko": "작업 {count}개. 첫 번째: {line}" },
  "验收标准，一行一条（留空表示不设）：": { en: "Acceptance criteria, one per line (leave empty for none):", "zh-TW": "驗收標準，一行一條（留空表示不設）：", "ja": "受け入れ基準を1行に1項目（空欄で未設定）：", "ko": "완료 기준을 한 줄에 하나씩 입력 (비우면 미설정):" },
  "工单「{title}」的验收标准已更新": { en: "Updated acceptance criteria for “{title}”", "zh-TW": "工單「{title}」的驗收標準已更新", "ja": "「{title}」の受け入れ基準を更新しました", "ko": "‘{title}’의 완료 기준을 수정했습니다" },
  "任务「{title}」的验收标准已更新": { en: "Updated acceptance criteria for “{title}”", "zh-TW": "任務「{title}」的驗收標準已更新", "ja": "「{title}」の受け入れ基準を更新しました", "ko": "‘{title}’의 완료 기준을 수정했습니다" },
  "钉成工单失败": { en: "Could not pin as task", "zh-TW": "釘成工單失敗", "ja": "タスクに固定できませんでした", "ko": "작업 고정 실패" },
  "钉成任务失败": { en: "Could not pin as task", "zh-TW": "釘成任務失敗", "ja": "タスクに固定できませんでした", "ko": "작업 고정 실패" },
  "免提": { en: "Hands-free", "zh-TW": "擴音", "ja": "ハンズフリー", "ko": "핸즈프리" },
  "免提中": { en: "Hands-free on", "zh-TW": "擴音中", "ja": "ハンズフリー中", "ko": "핸즈프리 사용 중" },
  "已是工单": { en: "Pinned", "zh-TW": "已是工單", "ja": "固定済み", "ko": "고정됨" },
  "已是任务": { en: "Pinned", "zh-TW": "已是任務", "ja": "固定済み", "ko": "고정됨" },
  "设为规划": { en: "Pin plan", "zh-TW": "設為規劃", "ja": "計画として固定", "ko": "계획으로 고정" },
  "关联会话": { en: "Link session", "zh-TW": "關聯會話", "ja": "セッションを関連付け", "ko": "세션 연결" },
  "子任务": { en: "Subtask", "zh-TW": "子任務", "ja": "サブタスク", "ko": "하위 작업" },
  "任务管理": { en: "Tasks", "zh-TW": "任務管理", "ja": "タスク管理", "ko": "작업 관리" },
  "小精灵": { en: "Sprite", "zh-TW": "小精靈", "ja": "スプライト", "ko": "스프라이트" },
  "全屏": { en: "Fullscreen", "zh-TW": "全螢幕", "ja": "全画面", "ko": "전체 화면" },
  "电话": { en: "Call", "zh-TW": "電話", "ja": "通話", "ko": "전화" },
  "打语音电话": { en: "Voice Call", "zh-TW": "打語音電話", "ja": "音声通話を開始", "ko": "음성 통화 시작" },
  "回到通话": { en: "Return to Call", "zh-TW": "回到通話", "ja": "通話に戻る", "ko": "통화로 돌아가기" },
  "新对话": { en: "New Chat", "zh-TW": "新對話", "ja": "新しいチャット", "ko": "새 대화" },
  "小精灵 AI 助手": { en: "Sprite AI Assistant", "zh-TW": "小精靈 AI 助手", "ja": "スプライト AI アシスタント", "ko": "스프라이트 AI 도우미" },
  "小精灵电话": { en: "Sprite Call", "zh-TW": "小精靈電話", "ja": "スプライト通話", "ko": "스프라이트 통화" },
  "免确认直发": { en: "Auto-Run", "zh-TW": "免確認直發", "ja": "確認なしで実行", "ko": "확인 없이 실행" },
  "写前先确认": { en: "Ask First", "zh-TW": "寫前先確認", "ja": "書き込み前に確認", "ko": "쓰기 전 확인" },
  "文字记录": { en: "Transcript", "zh-TW": "文字記錄", "ja": "文字起こし", "ko": "텍스트 기록" },
  "收起": { en: "Minimize", "zh-TW": "收起", "ja": "折りたたむ", "ko": "접기" },
  "静音": { en: "Mute" },
  "开麦": { en: "Unmute", "zh-TW": "開麥", "ja": "ミュート解除", "ko": "음소거 해제" },
  "键盘": { en: "Keyboard", "zh-TW": "鍵盤", "ja": "キーボード", "ko": "키보드" },
  "挂断": { en: "Hang up" },
  "重播": { en: "Replay", "zh-TW": "重播", "ja": "再生", "ko": "다시 재생" },
  "播进展": { en: "Briefing", "zh-TW": "播進展", "ja": "進捗を読み上げ", "ko": "진행 상황 읽기" },
  "我将为你执行以下操作": { en: "Ready to run this action", "zh-TW": "我將為你執行以下操作", "ja": "次の操作を実行します", "ko": "다음 작업을 실행합니다" },
  "可点确认，或直接说「确认」": { en: "Tap confirm or say “confirm”", "zh-TW": "可點確認，或直接說「確認」", "ja": "確認を押すか「確認」と発声", "ko": "확인을 누르거나 ‘확인’이라고 말하세요" },
  "确认执行": { en: "Confirm & Run", "zh-TW": "確認執行", "ja": "確認して実行", "ko": "확인 및 실행" },
  "执行中…": { en: "Running…", "zh-TW": "執行中…", "ja": "実行中…", "ko": "실행 중…" },
  "自动优选模型": { en: "Auto Best Model", "zh-TW": "自動優選模型", "ja": "最適モデルを自動選択", "ko": "최적 모델 자동 선택" },

  "RemoDeck · 多智能体远程控制台": {
    en: "RemoDeck · Multi-Agent Remote Console",
    "zh-TW": "RemoDeck · 多智慧體遠端控制台",
    ja: "RemoDeck · マルチエージェント・リモートコンソール",
    ko: "RemoDeck · 멀티 에이전트 원격 콘솔",
  },
  "本机": {"en": "This Mac", "zh-TW": "本機", "ja": "このMac", "ko": "이 Mac"},
  "+ 新建会话": { en: "+ New Session", "zh-TW": "+ 新增會話", ja: "+ 新規セッション", ko: "+ 새 세션" },
  "面板": { en: "Board", "zh-TW": "面板", ja: "ボード", ko: "보드" },
  "远程": { en: "Remote", "zh-TW": "遠端", ja: "リモート", ko: "원격" },
  "全部": { en: "All", "zh-TW": "全部", ja: "すべて", ko: "전체" },
  "多选": { en: "Select", "zh-TW": "多選", ja: "選択", ko: "선택" },
  "按住拖选 · Shift 连选": {
    en: "Drag to select · Shift+click range",
    "zh-TW": "按住拖選 · Shift 連選",
    ja: "ドラッグ選択 · Shift範囲選択",
    ko: "드래그 선택 · Shift 범위 선택",
  },
  "有更新": { en: "Update", "zh-TW": "有更新", ja: "更新あり", ko: "업데이트" },
  "自动更新": { en: "Auto-update", "zh-TW": "自動更新", ja: "自動更新", ko: "자동 업데이트" },
  "选择一个会话或新建任务": {
    en: "Select a session or start a new task",
    "zh-TW": "選擇一個會話或新增任務",
    ja: "セッションを選択するか新規タスクを開始",
    ko: "세션을 선택하거나 새 작업을 시작하세요",
  },
  "额度": { en: "Quota", "zh-TW": "額度", ja: "クォータ", ko: "할당량" },
  "通话": { en: "Voice", "zh-TW": "通話", ja: "音声", ko: "음성" },
  "朗读": { en: "Read", "zh-TW": "朗讀", ja: "読上", ko: "읽기" },
  "朗读播报": { en: "Read Aloud", "zh-TW": "朗讀播報", ja: "音声読み上げ", ko: "음성 읽어주기" },
  "按住 说话": { en: "Hold to Talk", "zh-TW": "按住 說話", ja: "押して話す", ko: "길게 눌러 말하기" },
  "松开 发送（上滑取消）": {
    en: "Release to Send (Slide up to cancel)",
    "zh-TW": "放開 傳送（上滑取消）",
    ja: "離して送信（上スライドで取消）",
    ko: "놓아서 전송 (위로 밀어 취소)",
  },
  "松开手指 取消发送": {
    en: "Release to Cancel",
    "zh-TW": "放開手指 取消傳送",
    ja: "指を離してキャンセル",
    ko: "손을 떼면 취소",
  },
  "正在识别并发送…": {
    en: "Transcribing & sending…",
    "zh-TW": "正在辨識並傳送…",
    ja: "音声認識して送信中…",
    ko: "음성 인식 및 전송 중…",
  },
  "切换回键盘输入": {
    en: "Switch to keyboard",
    "zh-TW": "切換回鍵盤輸入",
    ja: "キーボード入力に戻す",
    ko: "키보드 입력으로 전환",
  },
  "中断": { en: "Stop", "zh-TW": "中斷", ja: "停止", ko: "중단" },
  "中断当前执行": { en: "Interrupt current run", "zh-TW": "中斷目前執行", ja: "現在の実行を中断", ko: "현재 실행 중단" },
  "更多操作": { en: "More actions", "zh-TW": "更多操作", ja: "その他の操作", ko: "더 보기" },
  "关注项目": { en: "Pin Project", "zh-TW": "關注專案", ja: "プロジェクトを固定", ko: "프로젝트 고정" },
  "同目录新任务": { en: "New Task Here", "zh-TW": "同目錄新任務", ja: "同フォルダで新規タスク", ko: "이 폴더에서 새 작업" },
  "开启 Goal": { en: "Enable Goal", "zh-TW": "開啟 Goal", ja: "Goal を有効化", ko: "Goal 켜기" },
  "已开启 Goal": { en: "Goal Active", "zh-TW": "已開啟 Goal", ja: "Goal 有効", ko: "Goal 활성" },
  "重命名": { en: "Rename", "zh-TW": "重新命名", ja: "名前変更", ko: "이름 변경" },
  "加载本会话预览图": { en: "Load session previews", "zh-TW": "載入本會話預覽圖", ja: "プレビュー画像を読み込む", ko: "세션 미리보기 로드" },
  "归档": { en: "Archive", "zh-TW": "封存", ja: "アーカイブ", ko: "보관" },
  "刷新": { en: "Refresh", "zh-TW": "重新整理", ja: "更新", ko: "새로고침" },
  "适应宽度": { en: "Fit to width", "zh-TW": "適應寬度", ja: "幅に合わせる", ko: "너비에 맞추기" },
  "刷新当前视图": { en: "Refresh current view", "zh-TW": "重新整理目前檢視", ja: "現在のビューを更新", ko: "현재 보기 새로고침" },
  "刷新列表": { en: "Refresh list", "zh-TW": "重新整理列表", ja: "リストを更新", ko: "목록 새로고침" },
  "更多工具与设置": { en: "More Tools & Settings", "zh-TW": "更多工具與設定", ja: "その他のツールと設定", ko: "더 많은 도구 및 설정" },
  "定时任务": { en: "Automations", "zh-TW": "排程任務", ja: "定期タスク", ko: "예약 작업" },
  "版本与更新": { en: "Version & Updates", "zh-TW": "版本與更新", ja: "バージョンと更新", ko: "버전 및 업데이트" },
  "执行中": { en: "Running", "zh-TW": "執行中", ja: "実行中", ko: "실행 중" },
  "加载更早对话": { en: "Load earlier messages", "zh-TW": "載入更早對話", ja: "以前のメッセージを読み込む", ko: "이전 대화 불러오기" },
  "加载中…": { en: "Loading…", "zh-TW": "載入中…", ja: "読み込み中…", ko: "불러오는 중…" },
  "发送": { en: "Send", "zh-TW": "傳送", ja: "送信", ko: "전송" },
  "立即发送": { en: "Send Now", "zh-TW": "立即傳送", ja: "今すぐ送信", ko: "즉시 전송" },
  "排队": { en: "Queue", "zh-TW": "排隊", ja: "キュー", ko: "대기열" },
  "插话": { en: "Steer", "zh-TW": "插話", ja: "割り込み", ko: "끼어들기" },
  "取消": { en: "Cancel", "zh-TW": "取消", ja: "キャンセル", ko: "취소" },
  "关闭": { en: "Close", "zh-TW": "關閉", ja: "閉じる", ko: "닫기" },
  "复制": { en: "Copy", "zh-TW": "複製", ja: "コピー", ko: "복사" },
  "复制源码": { en: "Copy source", "zh-TW": "複製原始碼", ja: "ソースをコピー", ko: "소스 복사" },
  "复制图片": { en: "Copy image", "zh-TW": "複製圖片", ja: "画像をコピー", ko: "이미지 복사" },
  "下载图片": { en: "Download image", "zh-TW": "下載圖片", ja: "画像を保存", ko: "이미지 다운로드" },
  "图片已复制": { en: "Image copied", "zh-TW": "圖片已複製", ja: "画像をコピーしました", ko: "이미지를 복사했습니다" },
  "图表导出失败": { en: "Could not export diagram", "zh-TW": "圖表匯出失敗", ja: "図を出力できませんでした", ko: "다이어그램 내보내기 실패" },
  "当前浏览器无法复制图片，请下载图片": { en: "This browser cannot copy images. Download the image instead.", "zh-TW": "目前瀏覽器無法複製圖片，請下載圖片", ja: "このブラウザでは画像をコピーできません。画像を保存してください。", ko: "현재 브라우저에서는 이미지를 복사할 수 없습니다. 이미지를 다운로드하세요." },
  "复制命令": { en: "Copy command", "zh-TW": "複製指令", ja: "コマンドをコピー", ko: "명령 복사" },
  "下载": { en: "Download", "zh-TW": "下載", ja: "ダウンロード", ko: "다운로드" },
  "清除": { en: "Clear", "zh-TW": "清除", ja: "クリア", ko: "지우기" },
  "输入指令…": { en: "Type a prompt…", "zh-TW": "輸入指令…", ja: "プロンプトを入力…", ko: "명령을 입력하세요…" },
  "输入你想让智能体立即开始的任务…": {
    en: "Describe the task to start immediately…",
    "zh-TW": "輸入你想讓智慧體立即開始的任務…",
    ja: "エージェントに開始させるタスクを入力…",
    ko: "에이전트에게 바로 시작할 작업을 입력하세요…",
  },
  "只读 / 询问": { en: "Read-only / Ask", "zh-TW": "唯讀 / 詢問", ja: "読み取り専用 / 確認", ko: "읽기 전용 / 묻기" },
  "只读 / 每次询问": { en: "Read-only / Ask every time", "zh-TW": "唯讀 / 每次詢問", ja: "読み取り専用 / 毎回確認", ko: "읽기 전용 / 매번 묻기" },
  "自动安全命令 (Auto)": { en: "Auto safe commands", "zh-TW": "自動安全指令 (Auto)", ja: "安全なコマンドを自動実行", ko: "안전 명령 자동 실행" },
  "工作区读写": { en: "Workspace Read/Write", "zh-TW": "工作區讀寫", ja: "ワークスペース読み書き", ko: "작업 공간 읽기/쓰기" },
  "工作区读写（命令询问）": { en: "Workspace R/W (Ask cmds)", "zh-TW": "工作區讀寫（指令詢問）", ja: "ワークスペースR/W（コマンド確認）", ko: "작업 공간 R/W (명령 확인)" },
  "Turbo（自动批准）": { en: "Turbo (Auto-approve)", "zh-TW": "Turbo（自動核准）", ja: "Turbo（自動承認）", ko: "Turbo (자동 승인)" },
  "Turbo（自动批准全权限）": { en: "Turbo (Full auto-approve)", "zh-TW": "Turbo（自動核准全權限）", ja: "Turbo（全権限自動承認）", ko: "Turbo (전체 자동 승인)" },
  "仅规划 (Plan)": { en: "Plan only", "zh-TW": "僅規劃 (Plan)", ja: "計画のみ (Plan)", ko: "계획만 (Plan)" },
  "智能体": { en: "Agent", "zh-TW": "智慧體", ja: "エージェント", ko: "에이전트" },
  "实例": { en: "Profile", "zh-TW": "實例", ja: "プロファイル", ko: "프로필" },
  "模型": { en: "Model", "zh-TW": "模型", ja: "モデル", ko: "모델" },
  "思考强度": { en: "Reasoning", "zh-TW": "思考強度", ja: "推論強度", ko: "추론 강도" },
  "强度由 agy 决定": { en: "Set by agy", "zh-TW": "強度由 agy 決定", ja: "agy が強度を決定", ko: "agy에서 강도 결정" },
  "当前 agy 不支持在控制台调整编排器强度，请使用 agy 终端的 /model。": { en: "This agy version cannot adjust orchestrator effort in the console. Use /model in the agy terminal.", "zh-TW": "目前 agy 不支援在控制台調整編排器強度，請使用 agy 終端的 /model。", ja: "現在の agy はコンソールでの Orchestrator 強度調整に対応していません。agy ターミナルの /model を使用してください。", ko: "현재 agy는 콘솔에서 Orchestrator 강도를 조절할 수 없습니다. agy 터미널의 /model을 사용하세요." },
  "推理强度": { en: "Reasoning", "zh-TW": "推理強度", ja: "推論強度", ko: "추론 강도" },
  "权限模式": { en: "Permissions", "zh-TW": "權限模式", ja: "権限モード", ko: "권한 모드" },
  "工作目录": {"en": "Folder path", "zh-TW": "工作目錄", "ja": "フォルダーパス", "ko": "폴더 경로"},
  "工作目录（CWD）": { en: "Working Directory (CWD)", "zh-TW": "工作目錄（CWD）", ja: "作業ディレクトリ (CWD)", ko: "작업 디렉토리 (CWD)" },
  "留空使用用户主目录": { en: "Leave blank for home directory", "zh-TW": "留空使用使用者主目錄", ja: "空欄でホームディレクトリを使用", ko: "비워 두면 홈 디렉토리 사용" },
  "首条任务指令（可选）": { en: "Initial prompt (optional)", "zh-TW": "首條任務指令（可選）", ja: "最初のプロンプト（任意）", ko: "첫 작업 지시 (선택)" },
  "创建会话": { en: "Create Session", "zh-TW": "建立會話", ja: "セッションを作成", ko: "세션 만들기" },
  "新建远程会话": { en: "New Remote Session", "zh-TW": "新增遠端會話", ja: "新規リモートセッション", ko: "새 원격 세션" },
  "新建接续会话": { en: "Continue in New Session", "zh-TW": "新增接續會話", ja: "引き継ぎセッションを作成", ko: "이어하기 세션 만들기" },
  "手机远程配对与隧道": { en: "Mobile Remote & Tunnel", "zh-TW": "手機遠端配對與通道", ja: "モバイル接続 & トンネル", ko: "모바일 원격 연결 및 터널" },
  "一键免费隧道": { en: "Quick Free Tunnel", "zh-TW": "一鍵免費通道", ja: "ワンクリック無料トンネル", ko: "원클릭 무료 터널" },
  "一键免费隧道（免注册 · 临时扫码）": { en: "Quick Free Tunnel (Zero-signup · QR)", "zh-TW": "一鍵免費通道（免註冊 · 臨時掃碼）", ja: "無料クイックトンネル（登録不要 · QR）", ko: "무료 퀵 터널 (가입 불필요 · QR)" },
  "一键开启并生成二维码": { en: "Start Tunnel & Show QR", "zh-TW": "一鍵開啟並產生 QR Code", ja: "トンネル開始 & QRコード生成", ko: "터널 시작 및 QR 생성" },
  "关闭隧道": { en: "Stop Tunnel", "zh-TW": "關閉通道", ja: "トンネル停止", ko: "터널 중지" },
  "重置二维码": { en: "Reset QR Code", "zh-TW": "重設 QR Code", ja: "QRコード再発行", ko: "QR 코드 재설정" },
  "一键开启 Tailscale Funnel": { en: "Enable Tailscale Funnel", "zh-TW": "一鍵開啟 Tailscale Funnel", ja: "Tailscale Funnel を有効化", ko: "Tailscale Funnel 켜기" },
  "关闭 Funnel": { en: "Disable Funnel", "zh-TW": "關閉 Funnel", ja: "Funnel を無効化", ko: "Funnel 끄기" },
  "生成固定链接配对二维码": { en: "Generate Permanent QR", "zh-TW": "產生固定連結 QR Code", ja: "固定URL用QRコード生成", ko: "고정 URL QR 생성" },
  "配对并连接中继": { en: "Pair & Connect Relay", "zh-TW": "配對並連線中繼", ja: "リレーに接続・ペアリング", ko: "릴레이 페어링 및 연결" },
  "断开并撤销凭证": { en: "Disconnect & Revoke", "zh-TW": "中斷並撤銷憑證", ja: "切断して認証を失効", ko: "연결 해제 및 인증 취소" },
  "版本与自动更新": { en: "Version & Auto-Update", "zh-TW": "版本與自動更新", ja: "バージョンと自動更新", ko: "버전 및 자동 업데이트" },
  "当前运行版本": { en: "Current Version", "zh-TW": "目前執行版本", ja: "現在のバージョン", ko: "현재 실행 버전" },
  "待更新内容": { en: "Pending Changes", "zh-TW": "待更新內容", ja: "更新内容", ko: "업데이트 내역" },
  "立即检查": { en: "Check Now", "zh-TW": "立即檢查", ja: "今すぐ確認", ko: "지금 확인" },
  "一键更新并重启": { en: "Update & Restart", "zh-TW": "一鍵更新並重啟", ja: "更新して再起動", ko: "업데이트 및 재시작" },
  "重启服务": { en: "Restart Service", "zh-TW": "重啟服務", ja: "サービス再起動", ko: "서비스 재시작" },
  "更新桌面 App": { en: "Update Desktop App", "zh-TW": "更新桌面 App", ja: "デスクトップAppを更新", ko: "데스크톱 앱 업데이트" },
  "自动更新策略": { en: "Auto-Update Policy", "zh-TW": "自動更新策略", ja: "自動更新ポリシー", ko: "자동 업데이트 정책" },
  "定期自动检测新版本": { en: "Check for updates periodically", "zh-TW": "定期自動偵測新版本", ja: "新しいバージョンを定期確認", ko: "새 버전 주기적 자동 확인" },
  "AGY 发送前自动压缩上下文": { en: "Auto-compact AGY context before sending", "zh-TW": "AGY 傳送前自動壓縮上下文", ja: "AGY 送信前にコンテキストを自動圧縮", ko: "AGY 전송 전 컨텍스트 자동 압축" },
  "上下文较上次压缩增长超过阈值时，先执行 /compact 再发送消息，节省周额度": { en: "When context grows past the threshold since the last compaction, run /compact before sending to save weekly quota", "zh-TW": "上下文較上次壓縮增長超過閾值時，先執行 /compact 再傳送訊息，節省週額度", ja: "前回の圧縮からコンテキストが閾値を超えて増えたら、送信前に /compact を実行して週間クォータを節約", ko: "마지막 압축 이후 컨텍스트가 임계값을 넘으면 전송 전에 /compact 를 실행해 주간 할당량을 절약" },
  "AGY 遇到瞬时 401 自动续发一次继续": { en: "Auto-continue once on transient AGY 401 error", "zh-TW": "AGY 遇到瞬時 401 自動續發一次繼續", ja: "AGY の一時的な 401 エラー時に1回自動続行", ko: "AGY 일시적 401 오류 시 1회 자동 계속 전송" },
  "每小时 OAuth 令牌刷新间隙触发 401 中断时，延迟 2.5 秒自动补发一次「继续」（单轮最多 1 次）": { en: "When hourly OAuth refresh causes a transient 401 stop, wait 2.5s and automatically send \"Continue\" once per turn", "zh-TW": "每小時 OAuth 權杖重新整理間隙觸發 401 中斷時，延遲 2.5 秒自動補發一次「繼續」（單輪最多 1 次）", ja: "毎時の OAuth トークン更新の合間に一時的な 401 中断が発生した際、2.5秒待って1回だけ自動で「続行」を送信します（1ターン最大1回）", ko: "매시간 OAuth 토큰 갱신 틈새에 일시적 401 중단이 발생하면 2.5초 후 자동으로 '계속'을 1회 전송합니다(턴당 최대 1회)" },
  "闲时自动更新并重启服务": { en: "Auto-update & restart when idle", "zh-TW": "閒置時自動更新並重啟服務", ja: "アイドル時に自動更新・再起動", ko: "유휴 시 자동 업데이트 및 재시작" },
  "同步更新 macOS 桌面 App 壳子": { en: "Sync macOS Desktop App wrapper", "zh-TW": "同步更新 macOS 桌面 App 外殼", ja: "macOS デスクトップAppも同期更新", ko: "macOS 데스크톱 앱 래퍼 동기화" },
  "开车 / 免提语音通话": { en: "Hands-Free Voice Control", "zh-TW": "開車 / 免持語音通話", ja: "ハンズフリー音声コントロール", ko: "핸즈프리 음성 제어" },
  "语音通话控制球": { en: "Voice Control Orb", "zh-TW": "語音通話控制球", ja: "音声コントロールオーブ", ko: "음성 제어 오브" },
  "看对话": { en: "View Chat", "zh-TW": "看對話", ja: "チャットを見る", ko: "대화 보기" },
  "静音": { en: "Mute", "zh-TW": "靜音", ja: "ミュート", ko: "음소거" },
  "挂断": { en: "Hang Up", "zh-TW": "掛斷", ja: "通話終了", ko: "통화 종료" },
  "展开文字输入": { en: "Text Input", "zh-TW": "展開文字輸入", ja: "テキスト入力", ko: "텍스트 입력" },
  "播报进度": { en: "Announce Progress", "zh-TW": "播報進度", ja: "進捗を読み上げ", ko: "진행 상황 안내" },
  "后台任务完成或新审批时自动语音播报": {
    en: "Auto-announce task completions and approvals",
    "zh-TW": "背景任務完成或新核准時自動語音播報",
    ja: "タスク完了や承認待ちを自動で音声通知",
    ko: "백그라운드 작업 완료 및 승인 요청 자동 음성 안내",
  },
  "Agent 定时任务与后台唤起": { en: "Scheduled Tasks & Automations", "zh-TW": "Agent 排程任務與背景喚起", ja: "定期タスクとバックグラウンド実行", ko: "에이전트 예약 작업 및 백그라운드 실행" },
  "保存并启用托管": { en: "Save & Enable", "zh-TW": "儲存並啟用託管", ja: "保存して有効化", ko: "저장 및 활성화" },
  "测通": {"en": "Test", "zh-TW": "測通", "ja": "テスト", "ko": "테스트"},
  "添加图片": { en: "Attach Image", "zh-TW": "加入圖片", ja: "画像を添付", ko: "이미지 첨부" },
  "附件": { en: "Attach", "zh-TW": "附件", ja: "添付", ko: "첨부" },
  "添加附件": { en: "Attach Files", "zh-TW": "加入附件", ja: "ファイルを添付", ko: "파일 첨부" },
  "语言 / Language": { en: "Language", "zh-TW": "語言 / Language", ja: "言語 / Language", ko: "언어 / Language" },
  "等待审批": { en: "Needs Approval", "zh-TW": "等待核准", ja: "承認待ち", ko: "승인 대기" },
  "允许": { en: "Allow", "zh-TW": "允許", ja: "許可", ko: "허용" },
  "拒绝": { en: "Deny", "zh-TW": "拒絕", ja: "拒否", ko: "거부" },
  "始终允许": { en: "Always Allow", "zh-TW": "一律允許", ja: "常に許可", ko: "항상 허용" },
  "已完成": { en: "Done", "zh-TW": "已完成", ja: "完了", ko: "완료" },
  "已中断": { en: "Interrupted", "zh-TW": "已中斷", ja: "中断済み", ko: "중단됨" },
  "已归档": { en: "Archived", "zh-TW": "已封存", ja: "アーカイブ済み", ko: "보관됨" },
  "项目总控面板": { en: "Project Control Board", "zh-TW": "專案總控面板", ja: "プロジェクト統合ボード", ko: "프로젝트 제어 보드" },
  "运行中": { en: "Running", "zh-TW": "執行中", ja: "実行中", ko: "실행 중" },
  "待命": { en: "Idle", "zh-TW": "待命", ja: "待機中", ko: "대기 중" },
  "目标自动推进": { en: "Auto-advance Goal", "zh-TW": "目標自動推進", ja: "ゴール自動進行", ko: "목표 자동 진행" },
  "实时连接状态": { en: "Live connection status", "zh-TW": "即時連線狀態", ja: "リアルタイム接続状態", ko: "실시간 연결 상태" },
  "打开手机远程控制": { en: "Open Mobile Remote Control", "zh-TW": "開啟手機遠端控制", ja: "モバイルリモートを開く", ko: "모바일 원격 제어 열기" },
  "AI 开车 / 免提语音通话总控": { en: "Hands-Free AI Voice Console", "zh-TW": "AI 開車 / 免持語音通話總控", ja: "ハンズフリー AI 音声コントロール", ko: "핸즈프리 AI 음성 제어" },
  "图片大图预览": { en: "Image Preview", "zh-TW": "圖片大圖預覽", ja: "画像プレビュー", ko: "이미지 미리보기" },
  "文件预览": { en: "File Preview", "zh-TW": "檔案預覽", ja: "ファイルプレビュー", ko: "파일 미리보기" },
  "源码": { en: "Source", "zh-TW": "原始碼", ja: "ソース", ko: "소스" },
  "预览": { en: "Preview", "zh-TW": "預覽", ja: "プレビュー", ko: "미리보기" },
  "原图": { en: "Original", "zh-TW": "原圖", ja: "原寸画像", ko: "원본" },
  "上传原图到电脑，并将文件路径发给对话": { en: "Upload the original to the host and send its file path to the chat", "zh-TW": "上傳原圖到電腦，並將檔案路徑傳給對話", ja: "元の画像をパソコンにアップロードし、ファイルパスをチャットに送信します", ko: "컴퓨터에 원본을 업로드하고 채팅에 파일 경로를 보냅니다" },
  "正在上传原图…": { en: "Uploading original images…", "zh-TW": "正在上傳原圖…", ja: "元の画像をアップロード中…", ko: "원본 업로드 중…" },
  "未获取到原图路径": { en: "Could not get the original image path", "zh-TW": "未取得原圖路徑", ja: "元の画像のパスを取得できませんでした", ko: "원본 경로를 가져오지 못했습니다" },
  "会话已切换，原图未发送": { en: "Conversation changed. Original image was not sent.", "zh-TW": "對話已切換，原圖未傳送", ja: "会話が切り替わったため、元の画像は送信されませんでした", ko: "대화가 변경되어 원본을 보내지 않았습니다" },
  "原图新窗": { en: "Open Original", "zh-TW": "原圖新視窗", ja: "元の画像を新しいタブで開く", ko: "원본 새 창에서 열기" },
  "重置缩放": { en: "Reset Zoom", "zh-TW": "重設縮放", ja: "ズームをリセット", ko: "확대/축소 초기화" },
  "加载原图": { en: "Load Full Image", "zh-TW": "載入原圖", ja: "元画像を読み込む", ko: "원본 이미지 불러오기" },
  "换 Agent 继续": { en: "Continue with Another Agent", "zh-TW": "換 Agent 繼續", ja: "別のエージェントで続行", ko: "다른 에이전트로 계속" },
  "开启后将在未出现完成标记时自动推进": {
    en: "Automatically continue turns until completion marker appears",
    "zh-TW": "開啟後將在未出現完成標記時自動推進",
    ja: "完了マーカーが出るまで自動で次のターンを継続",
    ko: "완료 표시가 나올 때까지 자동으로 다음 턴을 계속 실행",
  },
  "选择工作目录（默认主目录）": {
    en: "Choose working directory (default: home)",
    "zh-TW": "選擇工作目錄（預設主目錄）",
    ja: "作業ディレクトリを選択（デフォルト：ホーム）",
    ko: "작업 디렉토리 선택 (기본값: 홈)",
  },
  "搜索项目或输入目录路径…": {
    en: "Search projects or enter directory path…",
    "zh-TW": "搜尋專案或輸入目錄路徑…",
    ja: "プロジェクトを検索またはパスを入力…",
    ko: "프로젝트 검색 또는 디렉토리 경로 입력…",
  },
  "浏览…": { en: "Browse…", "zh-TW": "瀏覽…", ja: "参照…", ko: "찾아보기…" },
  "从本机选择文件夹": {
    en: "Choose folder on host machine",
    "zh-TW": "從本機選擇資料夾",
    ja: "ホストPCからフォルダを選択",
    ko: "호스트에서 폴더 선택",
  },
  "默认工作区（用户主目录）": {
    en: "Default Workspace (Home Directory)",
    "zh-TW": "預設工作區（使用者主目錄）",
    ja: "デフォルト作業スペース（ホームディレクトリ）",
    ko: "기본 작업 공간 (홈 디렉토리)",
  },
  "使用此目录路径": {
    en: "Use this directory path",
    "zh-TW": "使用此目錄路徑",
    ja: "このディレクトリパスを使用",
    ko: "이 디렉토리 경로 사용",
  },
  "选择工作目录": {
    en: "Choose Working Directory",
    "zh-TW": "選擇工作目錄",
    ja: "作業ディレクトリを選択",
    ko: "작업 디렉토리 선택",
  },
  "点击选择或切换新会话的工作目录": {
    en: "Click to choose or switch the working directory for this new session",
    "zh-TW": "點擊選擇或切換新會話的工作目錄",
    ja: "クリックして新規セッションの作業ディレクトリを選択・切替",
    ko: "클릭하여 새 세션의 작업 디렉토리를 선택하거나 전환",
  },
  "没有匹配的项目，可直接输入完整目录路径后按回车使用": {
    en: "No matching projects; enter a full directory path and press Enter",
    "zh-TW": "沒有符合的專案，可直接輸入完整目錄路徑後按 Enter 使用",
    ja: "一致するプロジェクトがありません。フルパスを入力して Enter を押してください",
    ko: "일치하는 프로젝트가 없습니다. 전체 디렉토리 경로를 입력하고 Enter를 누르세요",
  },
  "搜索标题、对话内容或项目…": {
    en: "Search titles, chat content, or projects…",
    "zh-TW": "搜尋標題、對話內容或專案…",
    ja: "タイトル、会話内容、プロジェクトを検索…",
    ko: "제목, 대화 내용 또는 프로젝트 검색…",
  },
  "输入项目名、简称、标题或对话内容关键词…": {
    en: "Filter by project, alias, title, or chat content…",
    "zh-TW": "輸入專案名、簡稱、標題或對話內容關鍵詞…",
    ja: "プロジェクト名、別名、タイトル、会話内容で絞り込み…",
    ko: "프로젝트명, 별칭, 제목 또는 대화 내용 키워드로 필터…",
  },
  "正在检索历史对话内容…": {
    en: "Searching chat history…",
    "zh-TW": "正在搜尋歷史對話內容…",
    ja: "会話履歴を検索中…",
    ko: "대화 기록 검색 중…",
  },
  "正在搜索历史对话内容…": {
    en: "Searching chat history…",
    "zh-TW": "正在搜尋歷史對話內容…",
    ja: "会話履歴を検索中…",
    ko: "대화 기록 검색 중…",
  },
  "后台建立历史正文索引中…": {
    en: "Indexing chat history in background…",
    "zh-TW": "背景建立歷史正文索引中…",
    ja: "会話履歴インデックスをバックグラウンド構築中…",
    ko: "백그라운드에서 대화 기록 인덱싱 중…",
  },
  "请稍候，正在扫描历史对话正文…": {
    en: "Scanning chat history content…",
    "zh-TW": "請稍候，正在掃描歷史對話正文…",
    ja: "会話履歴本文をスキャン中…",
    ko: "대화 기록 본문을 스캔하는 중…",
  },
  "测智": { en: "IQ Bench", "zh-TW": "測智", "ja": "IQベンチ", "ko": "IQ 벤치" },
  "SVG 测智实验室": { en: "SVG IQ Benchmark Lab", "zh-TW": "SVG 測智實驗室", "ja": "SVG IQベンチラボ", "ko": "SVG IQ 벤치 실험실" },
  "空间 · 物理 · 动效": { en: "Spatial · Physics · Motion", "zh-TW": "空間 · 物理 · 動效", "ja": "空間・物理・動き", "ko": "공간 · 물리 · 동작" },
  "网上经典防背题 / 防降智 SVG 动画题库 · 支持多实例多模型同台横评": { en: "Classic & anti-nerf animated SVG benchmarks across multiple profiles & models", "zh-TW": "經典防背題 / 防降智 SVG 動畫題庫 · 支援多帳號多模型同台橫評", "ja": "暗記対策・性能低下検知のSVGアニメ問題集・複数アカウントとモデルを比較", "ko": "암기 방지 및 성능 저하 확인용 SVG 애니메이션 문제 · 여러 계정과 모델 비교" },
  "出题 & 选模型": { en: "Prompt & Models", "zh-TW": "出題 & 選模型", "ja": "問題とモデル", "ko": "문제 및 모델 선택" },
  "同台对比": { en: "Arena", "zh-TW": "同台對比", "ja": "アリーナ", "ko": "동시 비교" },
  "历史记录": { en: "History", "zh-TW": "歷史記錄", "ja": "履歴", "ko": "기록" },
  "选择 SVG 测智题目": { en: "Pick SVG Benchmark Prompt", "zh-TW": "選擇 SVG 測智題目", "ja": "SVGベンチ問題を選択", "ko": "SVG 벤치 문제 선택" },
  "全部题目": { en: "All", "zh-TW": "全部題目", "ja": "すべての問題", "ko": "모든 문제" },
  "经典名梗": { en: "Classics", "zh-TW": "經典名梗", "ja": "定番", "ko": "고전 문제" },
  "物理几何": { en: "Physics & Geometry", "zh-TW": "物理幾何", "ja": "物理と幾何", "ko": "물리 및 기하" },
  "精密机械": { en: "Mechanics", "zh-TW": "精密機械", "ja": "精密機械", "ko": "정밀 기계" },
  "空间光影": { en: "Scenes & Depth", "zh-TW": "空間光影", "ja": "空間と光", "ko": "공간과 조명" },
  "自定义题": { en: "Custom", "zh-TW": "自訂題", "ja": "カスタム問題", "ko": "사용자 지정 문제" },
  "微调题干": { en: "Edit Prompt", "zh-TW": "微調題幹", "ja": "問題を編集", "ko": "문제 수정" },
  "收起题干编辑": { en: "Hide Editor", "zh-TW": "收起題幹編輯", "ja": "編集を閉じる", "ko": "편집기 접기" },
  "选择参赛 Agent 与模型（支持多选）": { en: "Select Agents & Models (Multi-Select)", "zh-TW": "選擇參賽 Agent 與模型（支援多選）", "ja": "参加Agentとモデルを選択（複数可）", "ko": "참가 Agent 및 모델 선택 (복수 선택 가능)" },
  "全员主力": { en: "All Flagships", "zh-TW": "全員主力", "ja": "全主力モデル", "ko": "모든 주력 모델" },
  "清空": { en: "Clear", "zh-TW": "清空", "ja": "クリア", "ko": "비우기" },
  "思考程度": { en: "Thinking Level", "zh-TW": "思考程度", "ja": "思考レベル", "ko": "사고 수준" },
  "模型默认": { en: "Default", "zh-TW": "模型預設", "ja": "モデルのデフォルト", "ko": "모델 기본값" },
  "低思考": { en: "Low", "zh-TW": "低思考", "ja": "低", "ko": "낮음" },
  "中思考": { en: "Medium", "zh-TW": "中思考", "ja": "中", "ko": "중간" },
  "高思考": { en: "High", "zh-TW": "高思考", "ja": "高", "ko": "높음" },
  "超高思考": { en: "XHigh", "zh-TW": "超高思考", "ja": "非常に高い", "ko": "매우 높음" },
  "最高思考": { en: "Max", "zh-TW": "最高思考", "ja": "最大", "ko": "최대" },
  "极限思考": { en: "Ultra", "zh-TW": "極限思考", "ja": "極限", "ko": "극한" },
  "+强度": { en: "+Effort", "zh-TW": "+強度", "ja": "+思考強度", "ko": "+사고 강도" },
  "固定": { en: "Fixed", "zh-TW": "固定", "ja": "固定", "ko": "고정" },
  "盲测模式：隐藏模型名": { en: "Blind Mode: Hidden", "zh-TW": "盲測模式：隱藏模型名", "ja": "ブラインド：モデル名を隠す", "ko": "블라인드: 모델 이름 숨김" },
  "明牌模式": { en: "Open Mode", "zh-TW": "明牌模式", "ja": "モデル名を表示", "ko": "모델 이름 표시" },
  "开始同台测智": { en: "Run SVG Benchmark", "zh-TW": "開始同台測智", "ja": "ベンチ比較を開始", "ko": "벤치 비교 시작" },
  "同步重播": { en: "Replay All", "zh-TW": "同步重播", "ja": "同期再生", "ko": "동시 재생" },
  "暂停": { en: "Pause", "zh-TW": "暫停", "ja": "一時停止", "ko": "일시 정지" },
  "继续": { en: "Resume", "zh-TW": "繼續", "ja": "続ける", "ko": "계속" },
  "揭晓答案": { en: "Reveal Models", "zh-TW": "揭曉答案", "ja": "回答を表示", "ko": "정답 공개" },
  "停止全部": { en: "Stop All", "zh-TW": "停止全部", "ja": "すべて停止", "ko": "모두 중지" },
  "换题 / 重选": { en: "New Run", "zh-TW": "換題 / 重選", "ja": "問題変更・再選択", "ko": "문제 변경 / 다시 선택" },
  "视觉验收": { en: "Visual Judge", "zh-TW": "視覺驗收", "ja": "表示を確認", "ko": "시각적 검수" },
  "SVG 源码": { en: "SVG Source", "zh-TW": "SVG 原始碼", "ja": "SVGソース", "ko": "SVG 소스" },
  "原始回复": { en: "Raw Reply", "zh-TW": "原始回覆", "ja": "元の回答", "ko": "원본 응답" },
  "放大检视": { en: "Inspect", "zh-TW": "放大檢視", "ja": "拡大表示", "ko": "확대 보기" },
  "复制 SVG": { en: "Copy SVG", "zh-TW": "複製 SVG", "ja": "SVGをコピー", "ko": "SVG 복사" },
  "下载 .svg": { en: "Download .svg", "zh-TW": "下載 .svg", "ja": ".svgをダウンロード", "ko": ".svg 다운로드" },
  "重测": { en: "Retry", "zh-TW": "重測", "ja": "再テスト", "ko": "다시 테스트" },
  "打开对比": { en: "Open Arena", "zh-TW": "開啟對比", "ja": "比較を開く", "ko": "비교 열기" },
  "待跟进": { en: "Follow-up", "zh-TW": "待跟進", ja: "フォローアップ", ko: "후속 조치" },
  "待后续跟进": { en: "Follow-up Needed", "zh-TW": "待後續跟進", ja: "後続対応が必要", ko: "후속 조치 필요" },
  "标记待跟进": { en: "Mark Follow-up", "zh-TW": "標記待跟進", ja: "要対応としてマーク", ko: "후속 조치 표시" },
  "取消待跟进": { en: "Clear Follow-up", "zh-TW": "取消待跟進", ja: "要対応マークを解除", ko: "후속 조치 해제" },
  "已标记待后续跟进": { en: "Marked for follow-up", "zh-TW": "已標記待後續跟進", ja: "後続対応としてマーク済み", ko: "후속 조치로 표시됨" },
  "总结中": { en: "Summarizing", "zh-TW": "總結中", ja: "要約中", ko: "요약 중" },
  "总结中…": { en: "Summarizing…", "zh-TW": "總結中…", ja: "要約中…", ko: "요약 중…" },
  "待跟进 · 总结中…": { en: "Follow-up · Summarizing…", "zh-TW": "待跟進 · 總結中…", ja: "要対応 · 要約中…", ko: "후속 · 요약 중…" },
  "待跟进 · 重新总结中…": { en: "Follow-up · Re-summarizing…", "zh-TW": "待跟進 · 重新總結中…", ja: "要対応 · 再要約中…", ko: "후속 · 다시 요약 중…" },
  "正在轻量总结待跟进事项…": { en: "Summarizing what is pending…", "zh-TW": "正在輕量總結待跟進事項…", ja: "保留中の事項を要約中…", ko: "대기 중인 사항을 요약하는 중…" },
  "写一句在等什么或下一步要跟进什么…": { en: "Note what this session is waiting on or next steps…", "zh-TW": "寫一句在等什麼或下一步要跟進什麼…", ja: "待機理由や次の対応を一言で入力…", ko: "대기 중인 내용이나 다음 단계를 입력하세요…" },
  "重新总结": { en: "Re-summarize", "zh-TW": "重新總結", ja: "再要約", ko: "다시 요약" },
  "已处理好": { en: "Resolve", "zh-TW": "已處理好", ja: "対応完了", ko: "해결 완료" },
  "保存": { en: "Save", "zh-TW": "儲存", ja: "保存", ko: "저장" },
  "点击查看或编辑待跟进备注": { en: "Click to view or edit follow-up note", "zh-TW": "點擊查看或編輯待跟進備註", ja: "クリックしてフォローアップメモを表示・編集", ko: "클릭하여 후속 메모 보기 또는 편집" },
  "点击仅看或恢复全部待跟进会话": { en: "Filter follow-up sessions", "zh-TW": "點擊僅看或恢復全部待跟進會話", ja: "要対応セッションで絞り込み", ko: "후속 조치 세션만 보기/해제" },
  "标记当前会话为待后续跟进，并自动轻量总结在等什么": { en: "Mark this session for follow-up and summarize what it is waiting on", "zh-TW": "標記當前會話為待後續跟進，並自動輕量總結在等什麼", ja: "要対応としてマークし待機内容を要約", ko: "현재 세션을 후속 조치로 표시하고 대기 내용 요약" },
  "重新轻量化总结当前会话在等什么": { en: "Re-summarize what this session is waiting on", "zh-TW": "重新輕量化總結當前會話在等什麼", ja: "このセッションの待機内容を再要約", ko: "이 세션의 대기 내용을 다시 요약" },
  "待跟进备注": { en: "Follow-up note", "zh-TW": "待跟進備註", ja: "フォローアップメモ", ko: "후속 조치 메모" },
  "待跟进设置失败": { en: "Failed to update follow-up status", "zh-TW": "待跟進設定失敗", ja: "フォローアップ設定に失敗しました", ko: "후속 조치 설정 실패" },
  "已取消待跟进标记": { en: "Follow-up cleared", "zh-TW": "已取消待跟進標記", ja: "要対応マークを解除しました", ko: "후속 조치 표시가 해제되었습니다" },
  "已标记待跟进，正在轻量化总结…": { en: "Marked follow-up; summarizing…", "zh-TW": "已標記待跟進，正在輕量化總結…", ja: "要対応としてマークし要約中…", ko: "후속 조치로 표시하고 요약 중…" },
  "正在重新总结待跟进事项…": { en: "Re-summarizing follow-up…", "zh-TW": "正在重新總結待跟進事項…", ja: "フォローアップ内容を再要約中…", ko: "후속 사항을 다시 요약 중…" },
  "待跟进备注已保存": { en: "Follow-up note saved", "zh-TW": "待跟進備註已儲存", ja: "フォローアップメモを保存しました", ko: "후속 조치 메모가 저장되었습니다" },
  "网页 AI": { en: "Web AI", "zh-TW": "網頁 AI", ja: "Web AI", ko: "웹 AI" },
  "一键安装油猴脚本 (.user.js)": { en: "Install Userscript (.user.js)", "zh-TW": "一鍵安裝油猴腳本 (.user.js)", "zh-TW": "一鍵安裝油猴腳本 (.user.js)", "ja": "ユーザースクリプトをインストール (.user.js)", "ko": "사용자 스크립트 설치 (.user.js)" },
  "一键连接已装扩展": { en: "Pair Extension in 1 Click", "zh-TW": "一鍵連接已裝擴展", "zh-TW": "一鍵連接已裝擴充功能", "ja": "インストール済み拡張機能に接続", "ko": "설치된 확장 프로그램 연결" },
  "打开扩展目录": { en: "Open Extension Folder", "zh-TW": "打開擴展目錄", "zh-TW": "開啟擴充功能目錄", "ja": "拡張機能フォルダを開く", "ko": "확장 프로그램 폴더 열기" },
  "下载扩展 .zip": { en: "Download .zip", "zh-TW": "下載擴展 .zip", "zh-TW": "下載擴充功能 .zip", "ja": "拡張機能の.zipをダウンロード", "ko": "확장 프로그램 .zip 다운로드" },
  "Chrome 扩展已一键配对连接": { en: "Chrome extension paired", "zh-TW": "Chrome 擴展已一鍵配對連接", "zh-TW": "Chrome 擴充功能已配對連接", "ja": "Chrome拡張機能を接続しました", "ko": "Chrome 확장 프로그램이 연결되었습니다" },
  "设置": { en: "Settings", "zh-TW": "設定", ja: "設定", ko: "설정" },
  "设置分类": { en: "Settings categories", "zh-TW": "設定分類", ja: "設定カテゴリ", ko: "설정 분류" },
  "常规与会话": { en: "General & Sessions", "zh-TW": "常規與會話", ja: "一般とセッション", ko: "일반 및 세션" },
  "引擎策略": { en: "Engine Policies", "zh-TW": "引擎策略", ja: "エンジンポリシー", ko: "엔진 정책" },
  "记忆与技能": { en: "Memory & Skills", "zh-TW": "記憶與技能", ja: "メモリとスキル", ko: "메모리 및 스킬" },
  "扩展与桥接": { en: "Extensions & Bridge", "zh-TW": "擴展與橋接", ja: "拡張とブリッジ", ko: "확장 및 브리지" },
  "界面语言": { en: "Language", "zh-TW": "介面語言", ja: "表示言語", ko: "표시 언어" },
  "本机使用习惯统计": { en: "Local usage analytics", "zh-TW": "本機使用習慣統計", ja: "ローカル利用統計", ko: "로컬 사용 통계" },
  "打开设置": { en: "Open Settings", "zh-TW": "打開設定", ja: "設定を開く", ko: "설정 열기" },
  "查看习惯分析": { en: "View Usage Insights", "zh-TW": "查看習慣分析", ja: "利用分析を見る", ko: "사용 분석 보기" },
  "检查 CLI 更新": { en: "Check CLI Updates", "zh-TW": "檢查 CLI 更新", ja: "CLI 更新を確認", ko: "CLI 업데이트 확인" },
  "管理常规、引擎策略、共享记忆与桥接扩展设置": { en: "Manage general, engine policies, shared memory, and bridge settings", "zh-TW": "管理常規、引擎策略、共享記憶與橋接擴展設定", ja: "一般・エンジン・共有メモリ・ブリッジ設定を管理", ko: "일반, 엔진 정책, 공유 메모리 및 브리지 설정 관리" },
  "打开设置（常规、引擎策略、记忆与桥接）": { en: "Open Settings (General, Engine, Memory & Bridge)", "zh-TW": "打開設定（常規、引擎策略、記憶與橋接）", ja: "設定を開く（一般・エンジン・メモリ・ブリッジ）", ko: "설정 열기 (일반, 엔진, 메모리 및 브리지)" },
  "管理界面语言、会话标题同步与本机统计偏好。": { en: "Manage display language, session title sync, and local telemetry preferences.", "zh-TW": "管理介面語言、會話標題同步與本機統計偏好。", ja: "表示言語、タイトル同期、ローカル統計を設定します。", ko: "표시 언어, 세션 제목 동기화 및 로컬 통계 설정을 관리합니다." },
  "切换控制台界面显示语言（即时生效）": { en: "Switch console display language immediately", "zh-TW": "切換控制台介面顯示語言（即時生效）", ja: "コンソールの表示言語を即座に切り替えます", ko: "콘솔 표시 언어를 즉시 전환합니다" },
  "仅在本机记录控件点击与页面停留，绝不记录对话内容或敏感路径": { en: "Records control clicks and dwell time locally only; never logs prompts or paths", "zh-TW": "僅在本機記錄控制項點擊與頁面停留，絕不記錄對話內容或敏感路徑", ja: "クリックと滞在時間のみをローカル記録し、プロンプトやパスは保存しません", ko: "컨트롤 클릭과 체류 시간만 로컬에 기록하며 대화나 경로는 기록하지 않습니다" },
  "查看最近使用习惯与界面精简诊断": { en: "Inspect recent usage insights and UI simplification suggestions", "zh-TW": "查看最近使用習慣與介面精簡診斷", ja: "最近の利用傾向と UI 簡素化の提案を確認", ko: "최근 사용 습관 및 UI 간소화 진단 보기" },
  "控制智能体上下文压缩与异常重试行为。": { en: "Configure Agent context compaction and retry behavior.", "zh-TW": "控制智慧體上下文壓縮與異常重試行為。", ja: "エージェントのコンテキスト圧縮と再試行を制御します。", ko: "에이전트 컨텍스트 압축 및 재시도 동작을 제어합니다." },
  "引擎登录与 CLI 版本": { en: "Engine sign-in & CLI versions", "zh-TW": "引擎登入與 CLI 版本", ja: "エンジンログインと CLI バージョン", ko: "엔진 로그인 및 CLI 버전" },
  "配置跨引擎共享记忆库目录、自动整理与三端技能同步。": { en: "Configure shared cross-engine memory path, auto-compaction, and skill sync.", "zh-TW": "配置跨引擎共享記憶庫目錄、自動整理與三端技能同步。", ja: "エンジン間共有メモリパス、自動整理、スキル同期を設定します。", ko: "크로스 엔진 공유 메모리 경로, 자동 정리 및 스킬 동기화를 구성합니다." },
  "管理桌面操控、浏览器网页额度桥接与薄 MCP 服务。": { en: "Manage Computer Use, browser web quota bridge, and thin MCP server.", "zh-TW": "管理桌面操控、瀏覽器網頁額度橋接與薄 MCP 服務。", ja: "デスクトップ操作・Web ブリッジ・Thin MCP サーバーを管理します。", ko: "데스크톱 제어, 웹 브리지 및 Thin MCP 서버를 관리합니다." },
  "会话标题、引擎策略、共享记忆、桌面操控与桥接配置已整合至「设置」": { en: "Title sync, engine policies, shared memory, Computer Use, and bridge settings have moved to Settings.", "zh-TW": "會話標題、引擎策略、共享記憶、桌面操控與橋接配置已整合至「設定」", ja: "タイトル同期・エンジン・共有メモリ・Computer Use・ブリッジは「設定」へ統合されました", ko: "제목 동기화, 엔진 정책, 공유 메모리, Computer Use 및 브리지 설정이 '설정'으로 통합되었습니다" },
  "账号": {"en": "Account", "zh-TW": "帳號", "ja": "アカウント", "ko": "계정"},
  "账号（原「实例」）": {"en": "Account (formerly “Profile”)", "zh-TW": "帳號（原「實例」）", "ja": "アカウント（旧「プロファイル」）", "ko": "계정 (이전 ‘프로필’)"},
  "中转站": {"en": "Custom endpoint", "zh-TW": "中轉站", "ja": "カスタムエンドポイント", "ko": "사용자 지정 엔드포인트"},
  "ChatGPT 登录": {"en": "ChatGPT sign-in", "zh-TW": "ChatGPT 登入", "ja": "ChatGPT ログイン", "ko": "ChatGPT 로그인"},
  "API Key": {"en": "API key", "zh-TW": "API Key", "ja": "APIキー", "ko": "API 키"},
  "Claude 订阅": {"en": "Claude plan", "zh-TW": "Claude 訂閱", "ja": "Claude プラン", "ko": "Claude 요금제"},
  "新会话": {"en": "New session", "zh-TW": "新會話", "ja": "新規セッション", "ko": "새 세션"},
  "+ 新会话": {"en": "+ New session", "zh-TW": "+ 新會話", "ja": "+ 新規セッション", "ko": "+ 새 세션"},
  "凭证备份": {"en": "Credential backups", "zh-TW": "憑證備份", "ja": "認証情報のバックアップ", "ko": "자격 증명 백업"},
  "Turbo · 全自动·不询问": {"en": "Turbo (auto-approve all)", "zh-TW": "Turbo · 全自動·不詢問", "ja": "Turbo（すべて自動承認）", "ko": "Turbo (모두 자동 승인)"},
  "全自动·不询问": {"en": "auto-approve all", "zh-TW": "全自動·不詢問", "ja": "すべて自動承認", "ko": "모두 자동 승인"},
  "先问我": {"en": "Ask first", "zh-TW": "先問我", "ja": "実行前に確認", "ko": "먼저 확인"},
  "项目": {"en": "Project", "zh-TW": "專案", "ja": "プロジェクト", "ko": "프로젝트"},
  "添加项目": {"en": "Add project", "zh-TW": "新增專案", "ja": "プロジェクトを追加", "ko": "프로젝트 추가"},
  "还没有项目": {"en": "No projects yet", "zh-TW": "還沒有專案", "ja": "プロジェクトはまだありません", "ko": "아직 프로젝트가 없습니다"},
  "清除筛选": {"en": "Clear filters", "zh-TW": "清除篩選", "ja": "フィルターを解除", "ko": "필터 지우기"},
  "打开实例文件夹": {"en": "Open instance folder", "zh-TW": "開啟執行個體資料夾", "ja": "インスタンスフォルダーを開く", "ko": "인스턴스 폴더 열기"},
  "以它为模板新建": {"en": "Create from this template", "zh-TW": "以此為範本新增", "ja": "この設定を使って新規作成", "ko": "이 설정으로 새로 만들기"},
  "配置 API": {"en": "Configure API", "zh-TW": "設定 API", "ja": "APIを設定", "ko": "API 설정"},
  "补充 Key": {"en": "Add missing key", "zh-TW": "補充 Key", "ja": "不足しているキーを追加", "ko": "누락된 키 추가"},
  "读到了 ~/.codex 配置，但没读到 Key（可能写在 ~/.zshrc 里）": {"en": "Found ~/.codex settings but no key (it may be in ~/.zshrc)", "zh-TW": "讀到了 ~/.codex 設定，但沒讀到 Key（可能寫在 ~/.zshrc 裡）", "ja": "~/.codexの設定はありますがキーが見つかりません（~/.zshrc内の可能性があります）", "ko": "~/.codex 설정은 있지만 키가 없습니다 (~/.zshrc에 있을 수 있습니다)"},
  "也让终端里的 codex 使用这个配置（写入 ~/.codex）": {"en": "Also use this setup in terminal codex (writes to ~/.codex)", "zh-TW": "也讓終端機裡的 codex 使用此設定（寫入 ~/.codex）", "ja": "ターミナルのcodexでも使用（~/.codexに書き込み）", "ko": "터미널 codex에서도 이 설정 사용 (~/.codex에 저장)"},
  "这会修改终端里 codex 正在使用的配置。已自动备份，可在「凭证备份」中一键还原。": {"en": "This changes the settings used by codex in your terminal. A backup is saved automatically; restore it from Credential backups.", "zh-TW": "這會修改終端機裡 codex 正在使用的設定。已自動備份，可在「憑證備份」中一鍵還原。", "ja": "ターミナルのcodex設定を変更します。自動バックアップは「認証情報のバックアップ」から復元できます。", "ko": "터미널 codex의 설정이 변경됩니다. 자동 백업은 ‘자격 증명 백업’에서 복원할 수 있습니다."},
  "替换这个账号的现有配置或凭证？替换前会自动备份。": {"en": "Replace this account’s settings or credentials? A backup will be saved first.", "zh-TW": "取代此帳號的現有設定或憑證？取代前會自動備份。", "ja": "このアカウントの設定や認証情報を置き換えますか？事前にバックアップします。", "ko": "이 계정의 설정이나 자격 증명을 교체할까요? 먼저 백업합니다."},
  "继承系统 Key": {"en": "Inherited system key", "zh-TW": "繼承系統 Key", "ja": "システムのキーを継承", "ko": "시스템 키 상속"},
  "存在 RemoDeck": {"en": "Stored in RemoDeck", "zh-TW": "儲存於 RemoDeck", "ja": "RemoDeckに保存", "ko": "RemoDeck에 저장됨"},
  "凭证文件": {"en": "Credential file", "zh-TW": "憑證檔案", "ja": "認証情報ファイル", "ko": "자격 증명 파일"},
  "配置文件": {"en": "Configuration file", "zh-TW": "設定檔", "ja": "設定ファイル", "ko": "설정 파일"},
  "测试并保存（会发送 1 条极短请求）": {"en": "Test and save (sends 1 very short request)", "zh-TW": "測試並儲存（會傳送 1 條極短請求）", "ja": "テストして保存（ごく短いリクエストを1件送信）", "ko": "테스트 및 저장 (아주 짧은 요청 1개 전송)"},
  "正在测试并保存…": {"en": "Testing and saving…", "zh-TW": "正在測試並儲存…", "ja": "テストして保存中…", "ko": "테스트 및 저장 중…"},
  "账号已测通": {"en": "Account test passed", "zh-TW": "帳號已測通", "ja": "アカウントのテスト成功", "ko": "계정 테스트 통과"},
  "认证失败，请检查 Key 和账号权限": {"en": "Authentication failed. Check the key and account permissions.", "zh-TW": "驗證失敗，請檢查 Key 與帳號權限", "ja": "認証に失敗しました。キーと権限を確認してください", "ko": "인증 실패. 키와 계정 권한을 확인하세요"},
  "测通失败，请检查接口地址、Key、模型或网络后重试": {"en": "Test failed. Check the endpoint, key, model and network, then retry.", "zh-TW": "測通失敗，請檢查接口地址、Key、模型或網路後重試", "ja": "テスト失敗。アドレス、キー、モデル、ネットワークを確認してください", "ko": "테스트 실패. 주소, 키, 모델 및 네트워크를 확인하고 다시 시도하세요"},
  "登录仍在进行，确定要终止登录？": {"en": "Sign-in is still running. Stop signing in?", "zh-TW": "登入仍在進行，確定要終止登入？", "ja": "ログイン中です。中止しますか？", "ko": "로그인이 진행 중입니다. 중지할까요?"},
  "请在电脑上完成这一步": {"en": "Please complete this step on your computer", "zh-TW": "請在電腦上完成這一步", "ja": "この操作はコンピューターで完了してください", "ko": "이 단계는 컴퓨터에서 완료하세요"},
  "已自动补全 https://": {"en": "Added https:// automatically", "zh-TW": "已自動補全 https://", "ja": "https://を自動補完しました", "ko": "https://를 자동으로 추가했습니다"},
  "此接口使用未加密 HTTP，请确认地址可信": {"en": "This endpoint uses unencrypted HTTP. Check that you trust it.", "zh-TW": "此接口使用未加密 HTTP，請確認地址可信", "ja": "暗号化されていないHTTPです。信頼できるアドレスか確認してください", "ko": "암호화되지 않은 HTTP입니다. 신뢰할 수 있는 주소인지 확인하세요"},
  "已移除请求路径后缀": {"en": "Removed request path suffix", "zh-TW": "已移除請求路徑後綴", "ja": "リクエストパスの末尾を除去しました", "ko": "요청 경로 접미사를 제거했습니다"},
  "已清理 Key：{count} 处": {"en": "Cleaned {count} key formatting issues", "zh-TW": "已清理 Key：{count} 處", "ja": "キーの書式を{count}箇所修正しました", "ko": "키 형식 {count}곳을 정리했습니다"},
  "请输入有效的接口地址": {"en": "Enter a valid endpoint URL", "zh-TW": "請輸入有效的接口地址", "ja": "有効なエンドポイントURLを入力してください", "ko": "올바른 엔드포인트 주소를 입력하세요"},
  "创建账号失败，请重试": {"en": "Could not create account. Please retry.", "zh-TW": "建立帳號失敗，請重試", "ja": "アカウントを作成できませんでした。再試行してください", "ko": "계정 생성 실패. 다시 시도하세요"},
  "接口地址": {"en": "Endpoint URL", "zh-TW": "接口地址", "ja": "エンドポイントURL", "ko": "엔드포인트 주소"},
  "默认模型": {"en": "Default model", "zh-TW": "預設模型", "ja": "デフォルトモデル", "ko": "기본 모델"},
  "获取模型": {"en": "Get models", "zh-TW": "取得模型", "ja": "モデルを取得", "ko": "모델 가져오기"},
  "高级设置": {"en": "Advanced settings", "zh-TW": "進階設定", "ja": "詳細設定", "ko": "고급 설정"},
  "协议": {"en": "Protocol", "zh-TW": "協定", "ja": "プロトコル", "ko": "프로토콜"},
  "名称（可选）": {"en": "Name (optional)", "zh-TW": "名稱（選填）", "ja": "名前（任意）", "ko": "이름 (선택)"},
  "可选择模型，也可手动填写": {"en": "Select a model or enter one manually", "zh-TW": "可選擇模型，也可手動填寫", "ja": "モデルを選択するか手入力してください", "ko": "모델을 선택하거나 직접 입력하세요"},
  "获取模型失败，请手动填写": {"en": "Could not get models. Enter one manually.", "zh-TW": "取得模型失敗，請手動填寫", "ja": "モデルを取得できませんでした。手入力してください", "ko": "모델을 가져오지 못했습니다. 직접 입력하세요"},
  "请输入 API Key": {"en": "Enter an API key", "zh-TW": "請輸入 API Key", "ja": "APIキーを入力してください", "ko": "API 키를 입력하세요"},
  "开始新会话": {"en": "Start a new session", "zh-TW": "開始新會話", "ja": "新規セッションを開始", "ko": "새 세션 시작"},
  "账号状态": {"en": "Account status", "zh-TW": "帳號狀態", "ja": "アカウントの状態", "ko": "계정 상태"},
  "已就绪 {count} 个账号": {"en": "{count} accounts ready", "zh-TW": "已就緒 {count} 個帳號", "ja": "{count}個のアカウントが利用可能", "ko": "계정 {count}개 준비됨"},
  "管理账号": {"en": "Manage accounts", "zh-TW": "管理帳號", "ja": "アカウントを管理", "ko": "계정 관리"},
  "托管账号": {"en": "Managed account", "zh-TW": "託管帳號", "ja": "管理アカウント", "ko": "관리 계정"},
  "保存失败，请重试": {"en": "Could not save. Please retry.", "zh-TW": "儲存失敗，請重試", "ja": "保存できませんでした。再試行してください", "ko": "저장 실패. 다시 시도하세요"},
  "已修复，请重新提交导入": {"en": "Fixed. Submit the import again.", "zh-TW": "已修復，請重新提交匯入", "ja": "修復しました。再度インポートしてください", "ko": "수정했습니다. 다시 가져오세요"},
  "修复失败，请重试": {"en": "Fix failed. Please retry.", "zh-TW": "修復失敗，請重試", "ja": "修復できませんでした。再試行してください", "ko": "수정 실패. 다시 시도하세요"},
  "添加项目失败，请重试": {"en": "Could not add project. Please retry.", "zh-TW": "新增專案失敗，請重試", "ja": "プロジェクトを追加できませんでした。再試行してください", "ko": "프로젝트 추가 실패. 다시 시도하세요"},
  "正在校验目录…": {"en": "Checking folder…", "zh-TW": "正在驗證目錄…", "ja": "フォルダーを確認中…", "ko": "폴더 확인 중…"},
  "✓ 目录存在": {"en": "✓ Folder exists", "zh-TW": "✓ 目錄存在", "ja": "✓ フォルダーが存在します", "ko": "✓ 폴더가 존재합니다"},
  "目录不存在": {"en": "Folder does not exist", "zh-TW": "目錄不存在", "ja": "フォルダーが存在しません", "ko": "폴더가 존재하지 않습니다"},
  "请选择目录": {"en": "Select a folder", "zh-TW": "請選擇目錄", "ja": "フォルダーを選択してください", "ko": "폴더를 선택하세요"},
  "请输入项目目录": {"en": "Enter a project folder", "zh-TW": "請輸入專案目錄", "ja": "プロジェクトフォルダーを入力してください", "ko": "프로젝트 폴더를 입력하세요"},
  "无法读取该目录，请检查路径或权限": {"en": "Cannot read this folder. Check the path and permissions.", "zh-TW": "無法讀取此目錄，請檢查路徑或權限", "ja": "フォルダーを読み取れません。パスと権限を確認してください", "ko": "폴더를 읽을 수 없습니다. 경로와 권한을 확인하세요"},
  "最近用过": {"en": "Recently used", "zh-TW": "最近用過", "ja": "最近使用した項目", "ko": "최근 사용"},
  "正在导入凭证…": {"en": "Importing credentials…", "zh-TW": "正在匯入憑證…", "ja": "認証情報をインポート中…", "ko": "자격 증명 가져오는 중…"},
  "请填写中转站接口地址": {"en": "Enter the custom endpoint URL", "zh-TW": "請填寫中轉站接口地址", "ja": "カスタムエンドポイントURLを入力してください", "ko": "사용자 지정 엔드포인트 주소를 입력하세요"},
  "请选择官方 Key 或中转站，并保留凭证重新提交": {"en": "Choose official key or custom endpoint, then resubmit the credentials", "zh-TW": "請選擇官方 Key 或中轉站，並保留憑證重新提交", "ja": "公式キーかカスタムエンドポイントを選んで再送信してください", "ko": "공식 키 또는 사용자 지정 엔드포인트를 선택하고 다시 제출하세요"},
  "请选择 OAuth 或 API Key，再重新提交": {"en": "Choose OAuth or API key, then resubmit", "zh-TW": "請選擇 OAuth 或 API Key，再重新提交", "ja": "OAuthかAPIキーを選んで再送信してください", "ko": "OAuth 또는 API 키를 선택하고 다시 제출하세요"},
  "同账号凭证已存在，推荐重新登录，也可确认替换或仍导入": {"en": "Credentials for this account already exist. Sign in again, or confirm replacement or import.", "zh-TW": "同帳號憑證已存在，建議重新登入，也可確認取代或仍匯入", "ja": "同じアカウントの認証情報があります。再ログイン、置き換え、またはインポートを選択してください", "ko": "같은 계정의 자격 증명이 있습니다. 다시 로그인하거나 교체 또는 가져오기를 선택하세요"},
  "凭证尚未导入，请检查选择后重新提交": {"en": "Credentials have not been imported. Check your choices and resubmit.", "zh-TW": "憑證尚未匯入，請檢查選擇後重新提交", "ja": "まだインポートしていません。選択を確認して再送信してください", "ko": "아직 가져오지 않았습니다. 선택을 확인하고 다시 제출하세요"},
  "Token 已导入": {"en": "Token imported", "zh-TW": "Token 已匯入", "ja": "トークンをインポートしました", "ko": "토큰을 가져왔습니다"},
  "替换前的凭证可在「凭证备份」中恢复": {"en": "Restore previous credentials from Credential backups", "zh-TW": "取代前的憑證可在「憑證備份」中還原", "ja": "以前の認証情報はバックアップから復元できます", "ko": "이전 자격 증명은 백업에서 복원할 수 있습니다"},
  "凭证导入失败，请检查凭证或重新登录": {"en": "Import failed. Check the credentials or sign in again.", "zh-TW": "憑證匯入失敗，請檢查憑證或重新登入", "ja": "インポートに失敗しました。認証情報を確認するか再ログインしてください", "ko": "가져오기 실패. 자격 증명을 확인하거나 다시 로그인하세요"},
  "一键修复": {"en": "Fix now", "zh-TW": "一鍵修復", "ja": "修復する", "ko": "바로 수정"},
  "账号类型": {"en": "Account type", "zh-TW": "帳號類型", "ja": "アカウントの種類", "ko": "계정 유형"},
  "凭证类型": {"en": "Credential type", "zh-TW": "憑證類型", "ja": "認証情報の種類", "ko": "자격 증명 유형"},
  "官方 Key": {"en": "Official key", "zh-TW": "官方 Key", "ja": "公式キー", "ko": "공식 키"},
  "请选择": {"en": "Choose", "zh-TW": "請選擇", "ja": "選択してください", "ko": "선택하세요"},
  "替换 / 仍导入": {"en": "Replace / Import anyway", "zh-TW": "取代 / 仍匯入", "ja": "置き換え・インポート", "ko": "교체 / 계속 가져오기"},
  "重新登录": {"en": "Sign in again", "zh-TW": "重新登入", "ja": "再ログイン", "ko": "다시 로그인"},
  "正在发起登录…": {"en": "Starting sign-in…", "zh-TW": "正在發起登入…", "ja": "ログイン開始中…", "ko": "로그인 시작 중…"},
  "账号配置": {"en": "Account settings", "zh-TW": "帳號設定", "ja": "アカウント設定", "ko": "계정 설정"},
  "首条任务指令": {"en": "First instruction", "zh-TW": "首條任務指令", "ja": "最初の指示", "ko": "첫 지시"},
  "Anthropic 中转站": {"en": "Anthropic custom endpoint", "zh-TW": "Anthropic 中轉站", "ja": "Anthropicカスタムエンドポイント", "ko": "Anthropic 사용자 지정 엔드포인트"},
  "Codex 中转站（Responses API）": {"en": "Codex custom endpoint (Responses API)", "zh-TW": "Codex 中轉站（Responses API）", "ja": "Codexカスタムエンドポイント（Responses API）", "ko": "Codex 사용자 지정 엔드포인트 (Responses API)"},
  "OpenAI 中转站（Chat Completions）": {"en": "OpenAI custom endpoint (Chat Completions)", "zh-TW": "OpenAI 中轉站（Chat Completions）", "ja": "OpenAIカスタムエンドポイント（Chat Completions）", "ko": "OpenAI 사용자 지정 엔드포인트 (Chat Completions)"},
  "连接与登录智能体": {"en": "Connect and sign in to Agents", "zh-TW": "連接與登入智慧體", "ja": "エージェントに接続・ログイン", "ko": "에이전트 연결 및 로그인"},
  "连接智能体": {"en": "Connect Agents", "zh-TW": "連接智慧體", "ja": "エージェントに接続", "ko": "에이전트 연결"},
  "未安装": {"en": "Not installed", "zh-TW": "未安裝", "ja": "未インストール", "ko": "설치되지 않음"},
  "待登录": {"en": "Sign-in required", "zh-TW": "待登入", "ja": "ログインが必要", "ko": "로그인 필요"},
  "立即对话": {"en": "Start chatting", "zh-TW": "立即對話", "ja": "会話を開始", "ko": "대화 시작"},
  "一键安装并登录": {"en": "Install and sign in", "zh-TW": "一鍵安裝並登入", "ja": "インストールしてログイン", "ko": "설치 및 로그인"},
  "浏览器 OAuth 登录": {"en": "Browser OAuth sign-in", "zh-TW": "瀏覽器 OAuth 登入", "ja": "ブラウザーでOAuthログイン", "ko": "브라우저 OAuth 로그인"},
  "设备码登录": {"en": "Device code sign-in", "zh-TW": "裝置碼登入", "ja": "デバイスコードでログイン", "ko": "기기 코드 로그인"},
  "订阅登录": {"en": "Plan sign-in", "zh-TW": "訂閱登入", "ja": "サブスクリプションでログイン", "ko": "요금제 로그인"},
  "应用内登录": {"en": "Sign in here", "zh-TW": "應用程式內登入", "ja": "アプリ内でログイン", "ko": "앱 내 로그인"},
  "尝试登录": {"en": "Try sign-in", "zh-TW": "嘗試登入", "ja": "ログインを試す", "ko": "로그인 시도"},
  "复制安装命令": {"en": "Copy install command", "zh-TW": "複製安裝指令", "ja": "インストールコマンドをコピー", "ko": "설치 명령 복사"},
  "API Key / 国产模型": {"en": "API key / Compatible models", "zh-TW": "API Key / 相容模型", "ja": "APIキー・互換モデル", "ko": "API 키 / 호환 모델"},
  "浏览器登录": {"en": "Browser sign-in", "zh-TW": "瀏覽器登入", "ja": "ブラウザーでログイン", "ko": "브라우저 로그인"},
  "换绑账号": {"en": "Switch account", "zh-TW": "切換帳號", "ja": "アカウントを切り替え", "ko": "계정 전환"},
  "开客户端": {"en": "Open client", "zh-TW": "開啟用戶端", "ja": "クライアントを開く", "ko": "클라이언트 열기"},
  "导入 Token": {"en": "Import token", "zh-TW": "匯入 Token", "ja": "トークンをインポート", "ko": "토큰 가져오기"},
  "刷新 Token": {"en": "Refresh token", "zh-TW": "重新整理 Token", "ja": "トークンを更新", "ko": "토큰 갱신"},
  "编辑 API": {"en": "Edit API", "zh-TW": "編輯 API", "ja": "APIを編集", "ko": "API 편집"},
  "终端登录": {"en": "Terminal sign-in", "zh-TW": "終端機登入", "ja": "ターミナルでログイン", "ko": "터미널 로그인"},
  "本机发现": {"en": "Detected on host", "zh-TW": "本機發現", "ja": "ホストで検出", "ko": "호스트에서 감지됨"},
  "托管多开": {"en": "Managed account", "zh-TW": "託管帳號", "ja": "管理アカウント", "ko": "관리 계정"},
  "我已登录，立即测通": {"en": "Signed in — test now", "zh-TW": "我已登入，立即測通", "ja": "ログイン済み・テストする", "ko": "로그인 완료 — 테스트"},
  "关闭终端": {"en": "Close terminal", "zh-TW": "關閉終端機", "ja": "ターミナルを閉じる", "ko": "터미널 닫기"},
  "应用内登录终端": {"en": "Sign-in terminal", "zh-TW": "應用程式內登入終端機", "ja": "ログインターミナル", "ko": "로그인 터미널"},
  "多开": {"en": "Add account", "zh-TW": "新增帳號", "ja": "アカウント追加", "ko": "계정 추가"},
  "多开账号": {"en": "Accounts", "zh-TW": "多帳號", "ja": "複数アカウント", "ko": "다중 계정"},
  "对话参数与账号健康": {"en": "Chat settings and account health", "zh-TW": "對話參數與帳號健康", "ja": "会話設定とアカウント状態", "ko": "대화 설정 및 계정 상태"},
  "账号已完成登录并由后台接管": {"en": "Account signed in and ready", "zh-TW": "帳號已完成登入並由背景接管", "ja": "アカウントのログインが完了しました", "ko": "계정 로그인 완료 및 준비됨"},
};


const WAVE2_ACCOUNT_TRANSLATIONS = {
  "智能体与账号": {
    "en": "Agents & accounts",
    "zh-TW": "智慧體與帳號",
    "ja": "エージェントとアカウント",
    "ko": "에이전트 및 계정"
  },
  "更多操作": {
    "en": "More actions",
    "zh-TW": "更多操作",
    "ja": "その他の操作",
    "ko": "추가 작업"
  },
  "改为独立": {
    "en": "Make independent",
    "zh-TW": "改為獨立",
    "ja": "独立させる",
    "ko": "독립 계정으로 전환"
  },
  "复制为独立账号": {
    "en": "Copy as independent account",
    "zh-TW": "複製為獨立帳號",
    "ja": "独立アカウントとしてコピー",
    "ko": "독립 계정으로 복사"
  },
  "以同一账号重新登录独立副本": {
    "en": "Sign in again to an independent copy",
    "zh-TW": "以同一帳號重新登入獨立副本",
    "ja": "同じアカウントで独立コピーに再ログイン",
    "ko": "동일 계정으로 독립 사본에 다시 로그인"
  },
  "替换登录": {
    "en": "Replace sign-in",
    "zh-TW": "替換登入",
    "ja": "ログインを置き換える",
    "ko": "로그인 교체"
  },
  "导入 auth.json": {
    "en": "Import auth.json",
    "zh-TW": "匯入 auth.json",
    "ja": "auth.jsonをインポート",
    "ko": "auth.json 가져오기"
  },
  "从登录 Shell 读取一次": {
    "en": "Read once from login shell",
    "zh-TW": "從登入 Shell 讀取一次",
    "ja": "ログインシェルから一度読み取る",
    "ko": "로그인 셸에서 한 번 읽기"
  },
  "本机配置（只读）": {
    "en": "Local configuration (read-only)",
    "zh-TW": "本機設定（唯讀）",
    "ja": "ローカル設定（読み取り専用）",
    "ko": "로컬 설정 (읽기 전용)"
  },
  "ChatGPT 账号": {
    "en": "ChatGPT account",
    "zh-TW": "ChatGPT 帳號",
    "ja": "ChatGPTアカウント",
    "ko": "ChatGPT 계정"
  },
  "API Key · 中转站": {
    "en": "API Key · Custom endpoint",
    "zh-TW": "API Key · 中轉站",
    "ja": "API Key・カスタムエンドポイント",
    "ko": "API Key · 사용자 지정 엔드포인트"
  },
  "粘贴自动拆分": {
    "en": "Split pasted configuration",
    "zh-TW": "貼上自動拆分",
    "ja": "貼り付けた設定を分解",
    "ko": "붙여넣은 설정 분리"
  },
  "解析粘贴内容": {
    "en": "Parse pasted text",
    "zh-TW": "解析貼上內容",
    "ja": "貼り付け内容を解析",
    "ko": "붙여넣기 분석"
  },
  "解析失败，请手动填写": {
    "en": "Parsing failed; enter fields manually",
    "zh-TW": "解析失敗，請手動填寫",
    "ja": "解析に失敗しました。手動で入力してください",
    "ko": "분석 실패. 직접 입력하세요"
  },
  "确定": {
    "en": "Certain",
    "zh-TW": "確定",
    "ja": "確定",
    "ko": "확실함"
  },
  "请选择候选值": {
    "en": "Choose a candidate",
    "zh-TW": "請選擇候選值",
    "ja": "候補を選択してください",
    "ko": "후보 선택"
  },
  "未确定，请手动填写": {
    "en": "Uncertain; enter manually",
    "zh-TW": "未確定，請手動填寫",
    "ja": "未確定です。手動で入力してください",
    "ko": "확실하지 않음. 직접 입력하세요"
  },
  "已清理粘贴格式，请核对字段": {
    "en": "Paste formatting cleaned; review the fields",
    "zh-TW": "已清理貼上格式，請核對欄位",
    "ja": "書式を整理しました。項目を確認してください",
    "ko": "붙여넣기 형식을 정리했습니다. 필드를 확인하세요"
  },
  "保留 {count} 项额外配置": {
    "en": "{count} extra settings retained",
    "zh-TW": "保留 {count} 項額外設定",
    "ja": "追加設定を{count}件保持",
    "ko": "추가 설정 {count}개 유지"
  },
  "未使用 {count} 行": {
    "en": "{count} unused lines",
    "zh-TW": "未使用 {count} 行",
    "ja": "未使用の行：{count}",
    "ko": "미사용 줄 {count}개"
  },
  "采用建议地址并保存": {
    "en": "Use suggested URL and save",
    "zh-TW": "採用建議網址並儲存",
    "ja": "推奨URLを採用して保存",
    "ko": "제안 주소 적용 및 저장"
  },
  "原地址返回 404，添加 /v1 后测通。是否采用 {url}？": {
    "en": "Original URL returned 404; adding /v1 worked. Use {url}?",
    "zh-TW": "原網址傳回 404，加入 /v1 後測通。是否採用 {url}？",
    "ja": "元のURLは404でしたが、/v1の追加で成功しました。{url}を採用しますか？",
    "ko": "원래 주소에서 404가 발생했으나 /v1 추가 후 성공했습니다. {url}을 사용할까요?"
  },
  "改为独立后将固定使用当前 Key，是否继续？": {
    "en": "An independent account will keep the current key. Continue?",
    "zh-TW": "改為獨立後將固定使用目前 Key，是否繼續？",
    "ja": "独立後は現在のキーを固定して使用します。続行しますか？",
    "ko": "독립 계정은 현재 키를 고정 사용합니다. 계속할까요?"
  },
  "已读取 {count} 项：{summary}": {
    "en": "Read {count} items: {summary}",
    "zh-TW": "已讀取 {count} 項：{summary}",
    "ja": "{count}件読み取りました：{summary}",
    "ko": "{count}개 읽음: {summary}"
  },
  "账号已更新": {
    "en": "Account updated",
    "zh-TW": "帳號已更新",
    "ja": "アカウントを更新しました",
    "ko": "계정 업데이트 완료"
  },
  "操作失败，请重试": {
    "en": "Action failed; try again",
    "zh-TW": "操作失敗，請重試",
    "ja": "操作に失敗しました。再試行してください",
    "ko": "작업 실패. 다시 시도하세요"
  },
  "与本机账号相同，推荐重新登录独立副本": {
    "en": "Same as the local account; sign in again to an independent copy (recommended)",
    "zh-TW": "與本機帳號相同，建議重新登入獨立副本",
    "ja": "ローカルと同じアカウントです。独立コピーへの再ログインを推奨します",
    "ko": "로컬 계정과 같습니다. 독립 사본에 다시 로그인하는 것을 권장합니다"
  },
  "确认继续导入": {
    "en": "Confirm import anyway",
    "zh-TW": "確認繼續匯入",
    "ja": "確認してインポートを続行",
    "ko": "계속 가져오기 확인"
  },
  "该账号已存在，请选择替换或仍作为新账号": {
    "en": "Account already exists; replace it or import as new",
    "zh-TW": "該帳號已存在，請選擇替換或仍作為新帳號",
    "ja": "アカウントは既に存在します。置き換えるか新規として追加してください",
    "ko": "이미 존재하는 계정입니다. 교체하거나 새 계정으로 가져오세요"
  },
  "替换已有账号": {
    "en": "Replace existing account",
    "zh-TW": "替換現有帳號",
    "ja": "既存アカウントを置き換える",
    "ko": "기존 계정 교체"
  },
  "仍作为新账号": {
    "en": "Import as new account",
    "zh-TW": "仍作為新帳號",
    "ja": "新規アカウントとして追加",
    "ko": "새 계정으로 가져오기"
  },
  "登录已过期，账号已保留，请重新登录": {
    "en": "Sign-in expired; account retained. Sign in again",
    "zh-TW": "登入已過期，帳號已保留，請重新登入",
    "ja": "ログインの期限が切れました。アカウントは保持されています。再ログインしてください",
    "ko": "로그인이 만료되었습니다. 계정은 유지됩니다. 다시 로그인하세요"
  },
  "选择完整 auth.json 登录文件；替换前自动备份，可在「凭证备份」中恢复。": {
    "en": "Choose a complete auth.json sign-in file. Existing credentials are backed up before replacement and can be restored from Credential backups.",
    "zh-TW": "選擇完整 auth.json 登入檔案；替換前自動備份，可在「憑證備份」中還原。",
    "ja": "完全なauth.jsonログインファイルを選択してください。置き換え前に自動バックアップされ、「認証情報バックアップ」から復元できます。",
    "ko": "완전한 auth.json 로그인 파일을 선택하세요. 교체 전 자동 백업되며 자격 증명 백업에서 복원할 수 있습니다。"
  }
};
Object.assign(WAVE2_ACCOUNT_TRANSLATIONS, {
  "已配置": { en: "Configured", "zh-TW": "已設定", ja: "設定済み", ko: "설정됨" },
  "安装": { en: "Install", "zh-TW": "安裝", ja: "インストール", ko: "설치" },
  "登录": { en: "Sign in", "zh-TW": "登入", ja: "ログイン", ko: "로그인" },
  "删除": { en: "Delete", "zh-TW": "刪除", ja: "削除", ko: "삭제" },
  "检测到登录凭证，请导入完整 auth.json": { en: "Sign-in credentials detected; import the complete auth.json", "zh-TW": "偵測到登入憑證，請匯入完整 auth.json", ja: "ログイン認証情報を検出しました。完全なauth.jsonをインポートしてください", ko: "로그인 자격 증명이 감지되었습니다. 완전한 auth.json을 가져오세요" },
  "已将地址与 Key 放回正确字段": { en: "URL and key moved to the correct fields", "zh-TW": "已將網址與 Key 放回正確欄位", ja: "URLとキーを正しい項目に戻しました", ko: "주소와 키를 올바른 필드로 이동했습니다" },
  "已停用": { en: "Disabled", "zh-TW": "已停用", ja: "無効", ko: "비활성화됨" },
  "重新启用": { en: "Re-enable", "zh-TW": "重新啟用", ja: "再度有効にする", ko: "다시 활성화" },
  "仅历史": { en: "History only", "zh-TW": "僅歷史", "ja": "履歴のみ", ko: "기록 전용" },
  "额度耗尽": { en: "Quota exhausted", "zh-TW": "額度耗盡", ja: "枠を使い切りました", ko: "할당량 소진" },
  "刷新额度": { en: "Refresh limits", "zh-TW": "重新整理額度", ja: "利用枠を更新", ko: "한도 새로 고침" },
  "有未用重置机会，前往 Claude 查看": { en: "Unused reset · View in Claude", "zh-TW": "有未用重設機會，前往 Claude 查看", ja: "未使用のリセットを Claude で確認", ko: "남은 초기화 기회 · Claude에서 확인" },
  "剩余重置次数为 0": { en: "0 resets left", "zh-TW": "剩餘重設次數為 0", ja: "リセット残り0回", ko: "초기화 0회 남음" },
  "重置额度（剩 {count} 次）": { en: "Reset limits ({count} left)", "zh-TW": "重設額度（剩 {count} 次）", ja: "利用枠をリセット（残り{count}回）", ko: "한도 초기화({count}회 남음)" },
  "{time} 到期": { en: "Expires {time}", "zh-TW": "{time} 到期", ja: "{time} まで有効", ko: "{time} 만료" },
  "最早 {time} 到期": { en: "First expires {time}", "zh-TW": "最早 {time} 到期", ja: "最短期限 {time}", ko: "최초 만료 {time}" },
  "长期有效": { en: "No expiration", "zh-TW": "長期有效", ja: "有効期限なし", ko: "만료 없음" },
  "到期时间未提供": { en: "Expiry unavailable", "zh-TW": "未提供到期時間", ja: "有効期限不明", ko: "만료일 정보 없음" },
  "确定消耗 1 次重置机会，重置 {account} 的 Codex 额度吗？": { en: "Use one reset credit to reset Codex limits for {account}?", "zh-TW": "確定使用 1 次重設機會，重設 {account} 的 Codex 額度嗎？", ja: "リセットを1回使い、{account} の Codex 利用枠をリセットしますか？", ko: "초기화 기회 1회를 사용하여 {account}의 Codex 한도를 초기화할까요?" },
  "Codex 额度已重置": { en: "Codex limits reset", "zh-TW": "Codex 額度已重設", ja: "Codex の利用枠をリセットしました", ko: "Codex 한도가 초기화되었습니다" },
  "当前无需重置，未扣次数": { en: "No reset needed. No credit used.", "zh-TW": "目前無需重設，未扣次數", ja: "リセットは不要です。回数は減っていません", ko: "초기화가 필요하지 않아 횟수가 차감되지 않았습니다" },
  "没有可用的重置次数": { en: "No resets available", "zh-TW": "沒有可用的重設次數", ja: "リセット回数が残っていません", ko: "사용 가능한 초기화 횟수가 없습니다" },
  "该重置机会已使用": { en: "This reset credit was already used", "zh-TW": "此重設機會已使用", ja: "このリセットは使用済みです", ko: "이미 사용된 초기화 기회입니다" },
  "未能确认重置结果，请核对剩余次数": { en: "Reset unconfirmed. Check the remaining count.", "zh-TW": "無法確認重設結果，請核對剩餘次數", ja: "リセット結果が不明です。残り回数を確認してください", ko: "초기화 결과를 확인할 수 없습니다. 남은 횟수를 확인하세요" },
  "可用": { en: "Ready", "zh-TW": "可用", ja: "利用可能", ko: "사용 가능" },
  "限额冷却": { en: "Rate limited", "zh-TW": "限額冷卻", ja: "レート制限中", ko: "요율 제한" },
  "暂不可用": { en: "Unavailable", "zh-TW": "暫不可用", ja: "利用不可", ko: "사용 불가" },
  "已就绪": { en: "Ready", "zh-TW": "已就緒", ja: "準備完了", ko: "준비됨" },
  "待测": { en: "Untested", "zh-TW": "待測", ja: "未テスト", ko: "미확인" },
  "测通中…": { en: "Testing…", "zh-TW": "測通中…", ja: "テスト中…", ko: "테스트 중…" },
  "登录已过期": { en: "Sign-in expired", "zh-TW": "登入已過期", ja: "ログイン期限切れ", ko: "로그인 만료됨" },
  "添加新账号": { en: "Add account", "zh-TW": "新增帳號", ja: "アカウントを追加", ko: "새 계정 추가" },
  "查看与测试当前智能体的本机连接状态和额度。": { en: "Inspect and test the host status and quota for this agent.", "zh-TW": "檢視與測試目前智慧體的本機連線狀態與額度。", "ja": "このエージェントのホスト接続状態と利用枠を確認・テストします。", "ko": "이 에이전트의 호스트 연결 상태와 할당량을 확인하고 테스트합니다." },
  "每个账号使用独立隔离目录保存登录态；首次登录授权后即可关闭外部窗口，平时由 RemoDeck 在后台直接接管控制。": { en: "Each account keeps an isolated directory so RemoDeck can manage multiple accounts safely in the background.", "zh-TW": "每個帳號使用獨立隔離目錄保存登入狀態；首次登入授權後即可關閉外部視窗，平時由 RemoDeck 在背景直接接管控制。", ja: "各アカウントは分離された専用ディレクトリにログイン状態を保持し、バックグラウンドで安全に管理されます。", ko: "각 계정은 격리된 디렉터리에 로그인 상태를 저장하며 RemoDeck가 백그라운드에서 안전하게 관리합니다." },
});
Object.assign(DICTIONARY, WAVE2_ACCOUNT_TRANSLATIONS);
export const WAVE2_ACCOUNT_KEYS = Object.freeze(Object.keys(WAVE2_ACCOUNT_TRANSLATIONS));


Object.assign(DICTIONARY, {
  "添加历史项目": {
    "en": "Add past projects",
    "zh-TW": "新增歷史專案",
    "ja": "過去のプロジェクトを追加",
    "ko": "이전 프로젝트 추가"
  },
  "暂不添加": {
    "en": "Not now",
    "zh-TW": "暫不新增",
    "ja": "今は追加しない",
    "ko": "나중에 추가"
  },
  "添加": {
    "en": "Add",
    "zh-TW": "新增",
    "ja": "追加",
    "ko": "추가"
  },
  "个": {
    "en": "items",
    "zh-TW": "個",
    "ja": "件",
    "ko": "개"
  },
  "已就绪账号": {
    "en": "Accounts ready",
    "zh-TW": "已就緒帳號",
    "ja": "利用可能なアカウント",
    "ko": "준비된 계정"
  },
  "主目录": {
    "en": "Home",
    "zh-TW": "主目錄",
    "ja": "ホーム",
    "ko": "홈"
  },
  "目录导航": {
    "en": "Directory navigation",
    "zh-TW": "目錄導覽",
    "ja": "ディレクトリ移動",
    "ko": "디렉터리 탐색"
  },
  "显示隐藏目录": {
    "en": "Show hidden folders",
    "zh-TW": "顯示隱藏目錄",
    "ja": "隠しフォルダーを表示",
    "ko": "숨김 폴더 표시"
  },
  "已添加": {
    "en": "Added",
    "zh-TW": "已新增",
    "ja": "追加済み",
    "ko": "추가됨"
  },
  "没有子目录": {
    "en": "No subfolders",
    "zh-TW": "沒有子目錄",
    "ja": "サブフォルダーはありません",
    "ko": "하위 폴더 없음"
  },
  "添加此目录": {
    "en": "Add this folder",
    "zh-TW": "新增此目錄",
    "ja": "このフォルダーを追加",
    "ko": "이 폴더 추가"
  },
  "正在读取目录…": {
    "en": "Loading folders…",
    "zh-TW": "正在讀取目錄…",
    "ja": "フォルダーを読み込み中…",
    "ko": "폴더 읽는 중…"
  },
  "选择项目": {
    "en": "Choose project",
    "zh-TW": "選擇專案",
    "ja": "プロジェクトを選択",
    "ko": "프로젝트 선택"
  },
  "应用": {
    "en": "Apply",
    "zh-TW": "套用",
    "ja": "適用",
    "ko": "적용"
  },
  "这个账号缺少 API Key": {
    "en": "This account is missing an API key",
    "zh-TW": "這個帳號缺少 API Key",
    "ja": "このアカウントにはAPIキーがありません",
    "ko": "이 계정에 API 키가 없습니다"
  },
  "账号凭证已失效或没有访问权限": {
    "en": "Account credentials expired or access denied",
    "zh-TW": "帳號憑證已失效或沒有存取權限",
    "ja": "認証情報が無効かアクセス権がありません",
    "ko": "계정 자격 증명이 만료되었거나 접근 권한이 없습니다"
  },
  "系统钥匙串尚未解锁": {
    "en": "The system keychain is locked",
    "zh-TW": "系統鑰匙圈尚未解鎖",
    "ja": "システムキーチェーンがロックされています",
    "ko": "시스템 키체인이 잠겨 있습니다"
  },
  "暂时无法连接接口，请检查网络和地址": {
    "en": "Cannot reach the API; check the network and URL",
    "zh-TW": "暫時無法連線介面，請檢查網路和網址",
    "ja": "APIに接続できません。ネットワークとURLを確認してください",
    "ko": "API에 연결할 수 없습니다. 네트워크와 주소를 확인하세요"
  },
  "当前接口不支持所选模型": {
    "en": "This API does not support the selected model",
    "zh-TW": "目前介面不支援所選模型",
    "ja": "このAPIは選択したモデルに対応していません",
    "ko": "현재 API는 선택한 모델을 지원하지 않습니다"
  },
  "账号额度不足或请求过于频繁": {
    "en": "Account quota exceeded or too many requests",
    "zh-TW": "帳號額度不足或請求過於頻繁",
    "ja": "利用枠不足またはリクエスト過多です",
    "ko": "계정 할당량 부족 또는 요청이 너무 많습니다"
  },
  "本次执行失败，请检查账号和模型设置": {
    "en": "Execution failed; check account and model settings",
    "zh-TW": "本次執行失敗，請檢查帳號和模型設定",
    "ja": "実行に失敗しました。アカウントとモデル設定を確認してください",
    "ko": "실행에 실패했습니다. 계정과 모델 설정을 확인하세요"
  },
  "一键修钥匙串": {
    "en": "Repair keychain",
    "zh-TW": "一鍵修鑰匙圈",
    "ja": "キーチェーンを修復",
    "ko": "키체인 복구"
  },
  "重发": {
    "en": "Resend",
    "zh-TW": "重送",
    "ja": "再送信",
    "ko": "다시 보내기"
  },
  "修复已完成，请点击重发": {
    "en": "Repair complete; click Resend",
    "zh-TW": "修復已完成，請點擊重送",
    "ja": "修復完了。「再送信」を押してください",
    "ko": "복구 완료. 다시 보내기를 누르세요"
  },
  "发送失败，请修复后重发": {
    "en": "Send failed; repair and resend",
    "zh-TW": "傳送失敗，請修復後重送",
    "ja": "送信失敗。修復後に再送信してください",
    "ko": "전송 실패. 복구 후 다시 보내세요"
  },
  "切换账号": {
    "en": "Switch account",
    "zh-TW": "切換帳號",
    "ja": "アカウントを切り替え",
    "ko": "계정 전환"
  },
  "切换模型": {
    "en": "Switch model",
    "zh-TW": "切換模型",
    "ja": "モデルを切り替え",
    "ko": "모델 전환"
  }
});
export const WAVE1_TERMINOLOGY_KEYS = Object.freeze(["Anthropic 中转站", "Codex 中转站（Responses API）", "OpenAI 中转站（Chat Completions）", "账号", "账号（原「实例」）", "中转站", "ChatGPT 登录", "API Key", "Claude 订阅", "本机", "新会话", "+ 新会话", "凭证备份", "测通", "Turbo · 全自动·不询问", "全自动·不询问", "先问我", "工作目录", "项目", "添加项目", "还没有项目", "清除筛选", "以它为模板新建", "配置 API", "补充 Key", "读到了 ~/.codex 配置，但没读到 Key（可能写在 ~/.zshrc 里）", "也让终端里的 codex 使用这个配置（写入 ~/.codex）", "这会修改终端里 codex 正在使用的配置。已自动备份，可在「凭证备份」中一键还原。", "替换这个账号的现有配置或凭证？替换前会自动备份。", "继承系统 Key", "存在 RemoDeck", "凭证文件", "配置文件", "测试并保存（会发送 1 条极短请求）", "正在测试并保存…", "账号已测通", "认证失败，请检查 Key 和账号权限", "测通失败，请检查接口地址、Key、模型或网络后重试", "登录仍在进行，确定要终止登录？", "请在电脑上完成这一步", "已自动补全 https://", "此接口使用未加密 HTTP，请确认地址可信", "已移除请求路径后缀", "已清理 Key：{count} 处", "请输入有效的接口地址", "创建账号失败，请重试", "接口地址", "默认模型", "获取模型", "高级设置", "协议", "名称（可选）", "可选择模型，也可手动填写", "获取模型失败，请手动填写", "请输入 API Key", "开始新会话", "账号状态", "已就绪 {count} 个账号", "管理账号", "托管账号", "保存失败，请重试", "已修复，请重新提交导入", "修复失败，请重试", "添加项目失败，请重试", "正在校验目录…", "✓ 目录存在", "目录不存在", "请选择目录", "请输入项目目录", "无法读取该目录，请检查路径或权限", "最近用过", "正在导入凭证…", "请填写中转站接口地址", "请选择官方 Key 或中转站，并保留凭证重新提交", "请选择 OAuth 或 API Key，再重新提交", "同账号凭证已存在，推荐重新登录，也可确认替换或仍导入", "凭证尚未导入，请检查选择后重新提交", "Token 已导入", "替换前的凭证可在「凭证备份」中恢复", "凭证导入失败，请检查凭证或重新登录", "一键修复", "账号类型", "凭证类型", "官方 Key", "请选择", "替换 / 仍导入", "重新登录", "正在发起登录…", "账号配置", "首条任务指令"]);
const TERMINOLOGY_ALIASES = {"实例": "账号", "工作目录（CWD）": "工作目录", "新建远程会话": "新会话", "Turbo（自动批准）": "Turbo · 全自动·不询问", "Turbo（自动批准全权限）": "Turbo · 全自动·不询问"};
Object.assign(DICTIONARY, {
  "智能体": {"en": "Agent", "zh-TW": "智慧體", "ja": "エージェント", "ko": "에이전트"},
  "命令面板": {"en": "Command palette", "zh-TW": "命令面板", "ja": "コマンドパレット", "ko": "명령 팔레트"},
  "搜索命令、项目或会话": {"en": "Search commands, projects or sessions", "zh-TW": "搜尋命令、專案或對話", "ja": "コマンド、プロジェクト、セッションを検索", "ko": "명령, 프로젝트 또는 세션 검색"},
  "外观": {"en": "Appearance", "zh-TW": "外觀", "ja": "外観", "ko": "모양"},
  "主题": {"en": "Theme", "zh-TW": "主題", "ja": "テーマ", "ko": "테마"},
  "跟随系统": {"en": "System", "zh-TW": "跟隨系統", "ja": "システム", "ko": "시스템"},
  "跟随页面": { en: "Match page", "zh-TW": "跟隨頁面", ja: "ページに合わせる", ko: "페이지 설정" },
  "图表主题": { en: "Diagram theme", "zh-TW": "圖表主題", ja: "図のテーマ", ko: "다이어그램 테마" },
  "日间": {"en": "Light", "zh-TW": "日間", "ja": "ライト", "ko": "라이트"},
  "深色": {"en": "Dark", "zh-TW": "深色", "ja": "ダーク", "ko": "다크"},
  "切换主题": {"en": "Switch theme", "zh-TW": "切換主題", "ja": "テーマ切り替え", "ko": "테마 전환"},
  "首页": {"en": "Home", "zh-TW": "首頁", "ja": "ホーム", "ko": "홈"},
  "看板": {"en": "Board", "zh-TW": "看板", "ja": "ボード", "ko": "보드"},
  "更多智能体": {"en": "More agents", "zh-TW": "更多智慧體", "ja": "その他のエージェント", "ko": "더 많은 에이전트"},
  "配置显示的智能体": {"en": "Configure agent tabs", "zh-TW": "設定顯示的智慧體", "ja": "エージェントタブを設定", "ko": "에이전트 탭 설정"},
  "新手连接智能体引导": {"en": "Agent connection guide", "zh-TW": "新手連接智慧體引導", "ja": "エージェント接続ガイド", "ko": "에이전트 연결 안내"},
  "欢迎使用 RemoDeck — 先连接一个智能体即可开始": {"en": "Welcome to RemoDeck — connect an Agent to start", "zh-TW": "歡迎使用 RemoDeck — 先連接一個智慧體即可開始", "ja": "RemoDeck へようこそ — エージェントを接続して開始", "ko": "RemoDeck에 오신 것을 환영합니다 — 에이전트를 연결하여 시작하세요"},
  "立即安装并登录智能体": {"en": "Install and sign in to an Agent", "zh-TW": "立即安裝並登入智慧體", "ja": "エージェントをインストールしてログイン", "ko": "에이전트 설치 및 로그인"},
  "操作失败": {"en": "Action failed", "zh-TW": "操作失敗", "ja": "操作に失敗しました", "ko": "작업 실패"},
});
for (const [key, canonical] of Object.entries(TERMINOLOGY_ALIASES)) DICTIONARY[key] = { ...DICTIONARY[canonical], "zh-CN": canonical };
for (const [key, entry] of Object.entries(DICTIONARY)) entry["zh-CN"] ??= key;
export const TRANSLATIONS = Object.freeze(Object.fromEntries(SUPPORTED_LOCALES.map(({ code }) => [code, Object.freeze(Object.fromEntries(Object.entries(DICTIONARY).map(([key, entry]) => [key, entry[code]])))])));

const LOCALE_STATE_KEY = Symbol.for("agentControl.i18n.locale");
globalThis[LOCALE_STATE_KEY] ??= detectInitialLocale();

export function getLocale() {
  return globalThis[LOCALE_STATE_KEY];
}

const DYNAMIC_PATTERN_RULES = [
  {
    re: /^再显示\s*(\d+)\s*个任务$/,
    format: {
      "zh-CN": (m) => `再显示 ${m[1]} 个任务`,
      "zh-TW": (m) => `再顯示 ${m[1]} 個任務`,
      en: (m) => `Show ${m[1]} more tasks`,
      ja: (m) => `さらに ${m[1]} 件のタスクを表示`,
      ko: (m) => `작업 ${m[1]}개 더 보기`,
    },
  },
];

export function translateText(raw, locale = getLocale()) {
  if (!raw || typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const entry = DICTIONARY[trimmed];
  if (entry) {
    const translated = entry[locale] || entry.en;
    return translated ? raw.replace(trimmed, translated) : raw;
  }
  for (const rule of DYNAMIC_PATTERN_RULES) {
    const match = trimmed.match(rule.re);
    if (match) {
      const fn = rule.format[locale] || rule.format.en;
      return fn ? raw.replace(trimmed, fn(match)) : raw;
    }
  }
  return raw;
}

export function t(key, vars = null, locale = getLocale()) {
  let out = translateText(key, locale);
  if (vars && typeof vars === "object") {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

const EXCLUDED_CONTAINER_SELECTOR = [
  "code",
  "pre",
  "script",
  "style",
  "textarea",
  ".message-markdown",
  ".turn-user-text",
  ".tool-output",
  ".diff-view",
  ".active-cwd",
  ".topbar-more-cwd",
  "[data-no-i18n]",
].join(",");

const originalTextMap = new WeakMap();
const originalAttrMap = new WeakMap();

function isExcludedElement(el) {
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest(EXCLUDED_CONTAINER_SELECTOR));
}

function translateElementAttributes(el, locale) {
  if (!el || el.nodeType !== 1 || isExcludedElement(el)) return;
  let saved = originalAttrMap.get(el);
  if (!saved) {
    saved = {};
    originalAttrMap.set(el, saved);
  }
  for (const attr of ["title", "placeholder", "aria-label"]) {
    if (!el.hasAttribute(attr)) continue;
    const cur = el.getAttribute(attr);
    if (!(attr in saved)) {
      saved[attr] = cur;
    } else if (cur !== translateText(saved[attr], getLocale()) && cur !== saved[attr]) {
      // Dynamic JS updated the attribute; treat the new value as the latest source.
      saved[attr] = cur;
    }
    const next = translateText(saved[attr], locale);
    if (next !== cur) {
      el.setAttribute(attr, next);
    }
  }
}

function translateTextNode(node, locale) {
  if (!node || node.nodeType !== 3) return;
  const parent = node.parentElement;
  if (!parent || isExcludedElement(parent)) return;
  const cur = node.nodeValue;
  if (!cur || !cur.trim()) return;

  let src = originalTextMap.get(node);
  if (src === undefined) {
    src = cur;
    originalTextMap.set(node, src);
  } else if (cur !== translateText(src, getLocale()) && cur !== src) {
    src = cur;
    originalTextMap.set(node, src);
  }
  const next = translateText(src, locale);
  if (next !== cur) {
    node.nodeValue = next;
  }
}

export function applyDomTranslations(root = typeof document !== "undefined" ? document : null, locale = getLocale()) {
  if (!root) return;
  if (root.documentElement) {
    root.documentElement.lang = locale;
  }
  if (root.title) {
    if (!root.__acOriginalTitle) root.__acOriginalTitle = root.title;
    root.title = translateText(root.__acOriginalTitle, locale);
  }
  const container = root.body || root;
  if (!container || typeof root.createTreeWalker !== "function") return;
  const doc = root.nodeType === 9 ? root : root.ownerDocument;
  if (!doc) return;

  const elWalker = doc.createTreeWalker(container, 1 /* SHOW_ELEMENT */);
  let curEl = container;
  while (curEl) {
    translateElementAttributes(curEl, locale);
    curEl = elWalker.nextNode();
  }

  const textWalker = doc.createTreeWalker(container, 4 /* SHOW_TEXT */);
  let curText = textWalker.nextNode();
  while (curText) {
    translateTextNode(curText, locale);
    curText = textWalker.nextNode();
  }
}

export function setLocale(nextLocale, storage = typeof localStorage !== "undefined" ? localStorage : null) {
  const normalized = normalizeLocale(nextLocale) || "en";
  globalThis[LOCALE_STATE_KEY] = normalized;
  try {
    storage?.setItem?.(LOCALE_STORAGE_KEY, normalized);
  } catch {}
  if (typeof document !== "undefined") {
    applyDomTranslations(document, normalized);
    const selectEl = document.getElementById("localeSelect");
    if (selectEl && selectEl.value !== normalized) {
      selectEl.value = normalized;
    }
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("ac:locale-change", { detail: { locale: normalized } }));
  }
  return normalized;
}

export function installAutoDomTranslator(root = typeof document !== "undefined" ? document : null) {
  if (!root) return null;
  applyDomTranslations(root, getLocale());

  const selectEl = root.getElementById?.("localeSelect");
  if (selectEl) {
    selectEl.value = getLocale();
    selectEl.addEventListener("change", (ev) => {
      setLocale(ev.target.value);
    });
  }

  if (typeof MutationObserver === "undefined") return null;
  const target = root.body || root;
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled || getLocale() === "zh-CN") return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      applyDomTranslations(root, getLocale());
    });
  });
  observer.observe(target, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["title", "placeholder", "aria-label"],
  });
  return observer;
}

if (typeof window !== "undefined" && typeof document !== "undefined" && !window.AgentControlI18n) {
  window.AgentControlI18n = {
    getLocale,
    setLocale,
    t,
    translateText,
    applyDomTranslations,
    SUPPORTED_LOCALES,
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => installAutoDomTranslator(document), { once: true });
  } else {
    installAutoDomTranslator(document);
  }
}
