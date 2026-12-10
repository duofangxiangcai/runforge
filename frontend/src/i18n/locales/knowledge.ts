import type { LocaleModule } from '../types'

const knowledge: LocaleModule = {
  en: {
    knowledge: {
      title: 'Knowledge Base',
      allSources: 'All sources',
      searchPlaceholder: 'Search the knowledge base…',
      assistant: 'Assistant',
      assistantEmpty:
        'Ask about the knowledge base — answers are grounded and cite only retrieved sections.',
      assistantPlaceholder: 'Ask a question…',
      assistantTitle: 'Knowledge assistant',
      assistantClose: 'Close the assistant',
      assistantSend: 'Send question',
      deepSearch: 'Deep search',
      deepSearchHint: 'Deep search: let the assistant search multiple times before answering',
      // Admin-only (defence in depth — the real gate is the backend's 403). The cost is written into
      // the hint because the user needs to know it BEFORE clicking, not after: turning this on makes
      // the next answer take 20–90 seconds and cost 20–50x a normal turn.
      codeSearch: 'Allow code search',
      codeSearchHint:
        'Let the assistant search code in registered repositories. Admins only; once on, a deep search takes about 20–90 seconds and costs about 20–50x a normal answer.',
      // Shown instead of the hint above while the switch is disabled. It has to say WHY, not just
      // that it is off: a control that is greyed out with no explanation is the same puzzle as one
      // that has vanished.
      codeSearchCliModeHint:
        'Not available in CLI mode — that route answers through the selected knowledge base’s own research agent, which has no code-search channel. Turn CLI mode off to search code.',
      pluginKbSelect: 'Knowledge base',
      cliMode: 'CLI mode',
      cliModeHint: 'Answer with the plugin-KB’s native research agent, like in the CLI',
      statusSearching: 'Searching “{query}”…',
      statusReading: 'Reading a source…',
      // Its own status arm (not folded into statusReading's else) — an unclaimed status here used to
      // render as "Reading a source", a confidently wrong label for what is actually happening.
      codeSearching: 'Searching code…',
      // The degraded-retrieval caveat (design 2026-08-04 §6.1). Shared by the ask stream and the
      // diagram assistant, hence the neutral “this result”. Each reason says what was actually not
      // reached and what to do about it — never the enum name, which tells a user nothing.
      degradedTitle: 'Based on an incomplete search of the knowledge base',
      // The request FAILED — distinct from `degradedTitle`, which qualifies a result that exists.
      // Wording avoids "no results": the point is that nothing was searched, so the pane below says
      // nothing about what the knowledge base contains.
      requestFailedTitle: 'The knowledge base could not be reached',
      requestFailedHint:
        'The request failed. This is not an empty knowledge base. Nothing was searched, so draw no conclusion from what is or is not shown below. Try again. If it keeps failing, the knowledge service or your session needs attention.',
      degradedEmbedderUnavailable:
        'The semantic search service was unreachable, so only keyword matching ran. Sections worded differently from the question were never looked at — treat anything missing here as unchecked, not as absent.',
      degradedIndexEmpty:
        'The knowledge index had nothing to search, so this result is not based on the knowledge base at all. It says nothing about what the knowledge base does or does not contain.',
      degradedGrantsUnavailable:
        'Access rights for at least one source could not be read, so that whole source was left out. Content you are allowed to see may be missing; ask again after the next permission refresh.',
      degradedRerankerUnavailable:
        'Relevance re-ranking was unavailable, so the sections are in raw retrieval order. The most relevant section may not be among the ones used here.',
      // Distinct from the four above, which all describe a search that ran and could not be
      // trusted: this one is a search that never ran at all (design 2026-08-04 §6.1).
      degradedNotObserved:
        'This search never ran, so nothing here reflects the knowledge base at all — treat this as not asked, not as answered.',
      // The backend refuses a plugin-KB question it cannot serve rather than answering from the main
      // corpus (c0ddbee). Two headlines, because the two statuses are for two different people: a 400
      // is the caller's to fix, a 503 is the operator's. The backend's own sentence follows as the
      // detail line — it is what lists the knowledge bases that would have worked.
      askRefusedInput:
        'Not answered — the knowledge base this question named is not available. Pick another one; the assistant itself is working.',
      askRefusedUnavailable:
        'Not answered — this server cannot run the selected knowledge base’s own assistant. Nothing to fix from here; this one is for whoever runs the deployment.',
      // The request never got through at all — unlike the two above, where the backend thought it
      // over and refused, here the question was never even asked. The next step is to retry, not to
      // switch knowledge bases and not to call operations, so it has to be a sentence of its own.
      askFailed:
        'Not answered — the request to the knowledge base did not get through. Nothing here was searched, so draw no conclusion from an empty or half-finished answer; try again, and if it keeps failing the detail below is what to report.',
      resultsFor: '{count} results for “{query}”',
      resultsForOne: '1 result for “{query}”',
      searching: 'Searching…',
      loadingDocument: 'Loading document…',
      asOf: 'Data as of {date}.',
      noMatchingSections: 'No matching sections',
      // The same empty list, after a degraded retrieval. "No matching sections" is a claim about the
      // knowledge base; a search that could not read the index never established it (design
      // 2026-08-04 §6.1).
      noMatchingSectionsDegraded: 'Nothing found — but this search could not read the whole index',
      authoritativeSource: 'source',
      aiTranslation: 'AI translation',
      translating: 'Translating…',
      translationUnavailable: 'Translation unavailable',
      translationFailed: 'The translation failed.',
      languages: 'Display languages',
      resizeTree: 'Resize the document tree',
      emptyTree: 'The knowledge base has no documents yet',
      sourceKinds: {
        static: 'Static',
        gitlab: 'GitLab',
        wiki: 'Wiki',
      },
      selectDocument: 'Select a document to read',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      refreshStarted: 'Refresh started {time}.',
      refreshDone: 'Last refresh {time}.',
      refreshFailed: 'The last refresh failed.',
      refreshMergedNote:
        'A refresh was already running. Yours was merged, and one more pass follows.',
      refreshPollStopped: 'The status is no longer updating. Press Refresh to check again.',
    },
  },
  de: {
    knowledge: {
      title: 'Wissensdatenbank',
      allSources: 'Alle Quellen',
      searchPlaceholder: 'Wissensdatenbank durchsuchen…',
      assistant: 'Assistent',
      assistantEmpty:
        'Fragen Sie die Wissensdatenbank — Antworten sind belegt und zitieren nur gefundene Abschnitte.',
      assistantPlaceholder: 'Stellen Sie eine Frage…',
      assistantTitle: 'Wissensassistent',
      assistantClose: 'Assistent schließen',
      assistantSend: 'Frage senden',
      deepSearch: 'Tiefensuche',
      deepSearchHint: 'Tiefensuche: der Assistent darf mehrfach suchen, bevor er antwortet',
      codeSearch: 'Codesuche erlauben',
      codeSearchHint:
        'Der Assistent darf Code in registrierten Repositories durchsuchen. Nur für Admins; einmal aktiviert, dauert eine Tiefensuche etwa 20–90 Sekunden und kostet etwa das 20–50-fache einer normalen Antwort.',
      codeSearchCliModeHint:
        'Im CLI-Modus nicht verfügbar — dieser Weg antwortet über den eigenen Research-Agenten der gewählten Wissensdatenbank, der keinen Kanal für die Codesuche hat. Schalten Sie den CLI-Modus aus, um Code zu durchsuchen.',
      pluginKbSelect: 'Wissensdatenbank',
      cliMode: 'CLI-Modus',
      cliModeHint: 'Mit dem nativen Research-Agenten der Plugin-KB antworten, wie in der CLI',
      statusSearching: 'Suche „{query}“ …',
      statusReading: 'Lese eine Quelle …',
      codeSearching: 'Code wird durchsucht…',
      degradedTitle: 'Beruht auf einer unvollständigen Suche in der Wissensdatenbank',
      requestFailedTitle: 'Die Wissensdatenbank war nicht erreichbar',
      requestFailedHint:
        'Die Anfrage ist fehlgeschlagen. Die Wissensdatenbank ist nicht leer. Es wurde nichts durchsucht, ziehen Sie aus der Anzeige unten also keine Schlüsse. Versuchen Sie es erneut; bleibt der Fehler, muss der Wissensdienst oder Ihre Sitzung geprüft werden.',
      degradedEmbedderUnavailable:
        'Der semantische Suchdienst war nicht erreichbar, gesucht wurde nur nach Stichwörtern. Anders formulierte Abschnitte wurden gar nicht erst geprüft — was hier fehlt, gilt als ungeprüft, nicht als nicht vorhanden.',
      degradedIndexEmpty:
        'Der Index enthielt nichts Durchsuchbares. Dieses Ergebnis beruht nicht auf der Wissensdatenbank und sagt nichts darüber aus, was dort steht oder fehlt.',
      degradedGrantsUnavailable:
        'Die Zugriffsrechte mindestens einer Quelle konnten nicht gelesen werden, daher wurde diese Quelle vollständig ausgelassen. Inhalte, die Sie sehen dürfen, können fehlen; fragen Sie nach der nächsten Rechteaktualisierung erneut.',
      degradedRerankerUnavailable:
        'Die Relevanz-Nachsortierung war nicht verfügbar, die Abschnitte stehen in der reinen Trefferreihenfolge. Der treffendste Abschnitt ist möglicherweise nicht dabei.',
      degradedNotObserved:
        'Diese Suche wurde nie ausgeführt, nichts hier spiegelt die Wissensdatenbank wider — behandeln Sie dies als nicht gestellt, nicht als beantwortet.',
      askRefusedInput:
        'Nicht beantwortet — die in dieser Frage genannte Wissensdatenbank ist nicht verfügbar. Wählen Sie eine andere; der Assistent selbst funktioniert.',
      askRefusedUnavailable:
        'Nicht beantwortet — dieser Server kann den eigenen Assistenten der gewählten Wissensdatenbank nicht ausführen. Von hier aus nicht behebbar; das gehört dem Betrieb.',
      askFailed:
        'Nicht beantwortet — die Anfrage an die Wissensdatenbank kam nicht durch. Es wurde nichts durchsucht; ziehen Sie aus einer leeren oder abgebrochenen Antwort keine Schlüsse. Versuchen Sie es erneut; bleibt es dabei, ist die Detailzeile unten das, was Sie melden sollten.',
      resultsFor: '{count} Treffer für „{query}“',
      resultsForOne: '1 Treffer für „{query}“',
      searching: 'Suche…',
      loadingDocument: 'Dokument wird geladen…',
      asOf: 'Datenstand: {date}.',
      noMatchingSections: 'Keine passenden Abschnitte',
      noMatchingSectionsDegraded:
        'Nichts gefunden — diese Suche konnte den Index jedoch nicht vollständig lesen',
      authoritativeSource: 'Quelle',
      aiTranslation: 'KI-Übersetzung',
      translating: 'Übersetze…',
      translationUnavailable: 'Übersetzung nicht verfügbar',
      translationFailed: 'Die Übersetzung ist fehlgeschlagen.',
      languages: 'Anzeigesprachen',
      resizeTree: 'Breite der Dokumentstruktur ändern',
      emptyTree: 'Die Wissensdatenbank enthält noch keine Dokumente',
      sourceKinds: {
        static: 'Statisch',
        gitlab: 'GitLab',
        wiki: 'Wiki',
      },
      selectDocument: 'Wählen Sie ein Dokument zum Lesen aus',
      refresh: 'Aktualisieren',
      refreshing: 'Aktualisiere…',
      refreshStarted: 'Aktualisierung gestartet {time}.',
      refreshDone: 'Zuletzt aktualisiert {time}.',
      refreshFailed: 'Die letzte Aktualisierung ist fehlgeschlagen.',
      refreshMergedNote:
        'Eine Aktualisierung lief bereits. Ihre Anfrage wurde zusammengeführt, ein weiterer Durchlauf folgt.',
      refreshPollStopped:
        'Der Status wird nicht mehr aktualisiert. Zum erneuten Prüfen auf Aktualisieren klicken.',
    },
  },
  zh: {
    knowledge: {
      title: '知识库',
      allSources: '所有来源',
      searchPlaceholder: '搜索知识库…',
      assistant: '助手',
      assistantEmpty: '向知识库提问 —— 回答均有依据，且仅引用检索到的章节。',
      assistantPlaceholder: '输入问题…',
      assistantTitle: '知识库助手',
      assistantClose: '关闭助手',
      assistantSend: '发送问题',
      deepSearch: '深度搜索',
      deepSearchHint: '深度搜索：允许助手多次搜索后再作答',
      codeSearch: '允许检索代码',
      codeSearchHint:
        '让助手在已登记的仓库里检索代码。仅管理员可用；开启后深度检索约需 20–90 秒，成本约为普通问答的 20–50 倍。',
      codeSearchCliModeHint:
        'CLI 模式下不可用 —— 那条路由由所选知识库自带的检索代理作答，它没有代码检索通道。要检索代码请先关掉 CLI 模式。',
      pluginKbSelect: '知识库',
      cliMode: 'CLI 模式',
      cliModeHint: '用该 plugin-KB 的原生检索代理作答（与 CLI 一致）',
      statusSearching: '正在搜索"{query}"…',
      statusReading: '正在阅读来源…',
      codeSearching: '正在检索代码…',
      degradedTitle: '本结果基于一次不完整的知识库检索',
      requestFailedTitle: '知识库没连上',
      requestFailedHint:
        '这是一次**请求失败**，不是知识库为空 —— 本次什么都没检索，所以下面显示什么或没显示什么，都不能作为依据。请重试；若持续失败，需要检查知识服务或你的会话。',
      degradedEmbedderUnavailable:
        '语义检索服务不可用，本次只做了关键词匹配，与提问措辞不同的章节根本没有被检查过。这里没出现的内容属于「没查到」，不等于「知识库里没有」。',
      degradedIndexEmpty:
        '索引里没有任何可检索的内容，本结果并非基于知识库，也无法说明知识库里有没有相关内容。',
      degradedGrantsUnavailable:
        '至少有一个来源的访问权限读取失败，该来源被整体排除。你本来有权看到的内容可能因此缺失，请在下一次权限刷新后重新提问。',
      degradedRerankerUnavailable:
        '相关性重排服务不可用，章节按原始检索顺序给出，最相关的那一段可能并不在本次采用的范围内。',
      degradedNotObserved:
        '这次搜索根本没有执行，这里的内容并不反映知识库 —— 请当作"没有提问"而不是"已回答"。',
      askRefusedInput:
        '本次没有作答 —— 这个问题指定的知识库不可用。请换一个知识库；助手本身是正常的。',
      askRefusedUnavailable:
        '本次没有作答 —— 本服务器无法运行所选知识库自带的助手。这不是你这边能修的，请找负责部署的人。',
      askFailed:
        '本次没有作答 —— 这次请求根本没送到知识库。什么都没有被检索过，所以不要从空白或半截的答复里得出任何结论。请重试；如果一直失败，下面那行原文就是需要上报的内容。',
      resultsFor: '“{query}” 的 {count} 条结果',
      resultsForOne: '“{query}” 的 1 条结果',
      searching: '搜索中…',
      loadingDocument: '文档加载中…',
      asOf: '数据截至 {date}。',
      noMatchingSections: '没有匹配的章节',
      noMatchingSectionsDegraded: '没有找到内容 —— 但本次检索并没有读到完整的索引',
      authoritativeSource: '原文',
      aiTranslation: 'AI 翻译',
      translating: '翻译中…',
      translationUnavailable: '翻译不可用',
      translationFailed: '翻译失败。',
      languages: '显示语言',
      resizeTree: '调整文档树宽度',
      emptyTree: '知识库里还没有文档',
      sourceKinds: {
        static: '静态',
        gitlab: 'GitLab',
        wiki: 'Wiki',
      },
      selectDocument: '请选择要阅读的文档',
      refresh: '刷新',
      refreshing: '刷新中…',
      refreshStarted: '刷新开始于 {time}。',
      refreshDone: '上次刷新 {time}。',
      refreshFailed: '上次刷新失败。',
      refreshMergedNote: '已有刷新在进行，你的请求已合并，本轮结束后将再补一轮。',
      refreshPollStopped: '状态已停止更新，请点击刷新重新检查。',
    },
  },
}

export default knowledge
