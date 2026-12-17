<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
  import { RouterLink } from 'vue-router'
  import {
    HOVER_SWITCH_DELAY_MS,
    categoryDescriptionKey,
    categoryLabelKey,
    itemDescriptionKey,
    type MenuCategory,
    type MenuLocation,
  } from './menu'

  // The top bar's menu: a disclosure button and, while open, a panel under the bar with the
  // categories on the left and the selected category's pages on the right. The categories behave as
  // tabs (WAI-ARIA tabs pattern, roving tabindex); the pages are plain links. It is not an ARIA menu,
  // so the button carries aria-expanded and no popup role.
  //
  // Element Plus's menu and tabs do not support this panel's per-entry descriptions and hover
  // switching, so the panel is this app's own; the category rows are native buttons for that reason.

  const props = defineProps<{
    categories: MenuCategory[]
    /** Where the current route sits in the menu, or null for a page it does not list. */
    current: MenuLocation | null
    /** The current route's full path; any change to it closes the menu. */
    path: string
  }>()

  // Below this width the categories sit in a row above the pages (the @media rule in the style block
  // below uses the same width), and the arrow keys follow that layout.
  const ROW_LAYOUT_QUERY = '(max-width: 720px)'

  const root = ref<HTMLElement | null>(null)
  const isOpen = ref(false)
  const selectedId = ref<string | null>(null)

  const selected = computed(
    () => props.categories.find((c) => c.id === selectedId.value) ?? props.categories[0],
  )

  function open() {
    selectedId.value = props.current?.category.id ?? props.categories[0]?.id ?? null
    isOpen.value = true
    void nextTick(() => focusTab(selectedIndex()))
  }

  /** `returnFocus` when the person dismissed the menu from the keyboard and stays in the bar. */
  function close(returnFocus: boolean) {
    if (!isOpen.value) return
    cancelHover()
    isOpen.value = false
    if (returnFocus) root.value?.querySelector<HTMLElement>('.app-menu__trigger')?.focus()
  }

  function toggle() {
    if (isOpen.value) close(false)
    else open()
  }

  function select(id: string) {
    cancelHover()
    selectedId.value = id
  }

  // Any address change underneath the menu (a link elsewhere, back and forward, a new query) closes
  // it. A picked page closes it on the click itself, since picking the page on screen changes nothing.
  watch(
    () => props.path,
    () => close(false),
  )

  // Hover switches only after the pointer rests: on the way from a category to one of its pages the
  // pointer crosses the categories below, and those must not swap the pages out from under it.
  let hoverTimer: ReturnType<typeof setTimeout> | null = null
  function hoverStart(id: string) {
    cancelHover()
    if (id === selectedId.value) return
    hoverTimer = setTimeout(() => select(id), HOVER_SWITCH_DELAY_MS)
  }
  function cancelHover() {
    if (hoverTimer !== null) clearTimeout(hoverTimer)
    hoverTimer = null
  }

  // While open, two document listeners close the menu from outside it. Escape works wherever focus
  // is, since a click on the bar or the page can leave focus outside the open panel. A press outside
  // the menu closes it too: not every browser focuses a button it was clicked on (Safari, Firefox on
  // macOS), so the focusout handler below cannot see such a click.
  function onDocumentKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') close(true)
  }
  function onDocumentPointerdown(e: Event) {
    if (!root.value?.contains(e.target as Node)) close(false)
  }
  function listen(on: boolean) {
    if (on) {
      document.addEventListener('keydown', onDocumentKeydown)
      document.addEventListener('pointerdown', onDocumentPointerdown)
    } else {
      document.removeEventListener('keydown', onDocumentKeydown)
      document.removeEventListener('pointerdown', onDocumentPointerdown)
    }
  }
  watch(isOpen, listen)

  // Focus moving on to something outside the menu (Tab past the last page) closes it. Without a new
  // focus target (a click on the panel's own padding) it stays open.
  function onFocusOut(e: FocusEvent) {
    const next = e.relatedTarget as Node | null
    if (next && !root.value?.contains(next)) close(false)
  }

  const rowQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia(ROW_LAYOUT_QUERY) : null
  const inRow = ref(rowQuery?.matches ?? false)
  function onLayoutChange(e: MediaQueryListEvent) {
    inRow.value = e.matches
  }
  rowQuery?.addEventListener('change', onLayoutChange)

  onUnmounted(() => {
    cancelHover()
    listen(false)
    rowQuery?.removeEventListener('change', onLayoutChange)
  })

  // ---- keyboard ----------------------------------------------------------------------------------

  const tabEls = () => [...(root.value?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])]
  const pageEls = () => [...(root.value?.querySelectorAll<HTMLElement>('.app-menu__page') ?? [])]
  const wrap = (i: number, n: number) => (i + n) % n
  const selectedIndex = () =>
    Math.max(
      0,
      props.categories.findIndex((c) => c.id === selected.value?.id),
    )

  function focusTab(index: number) {
    tabEls()[index]?.focus()
  }

  function moveToTab(index: number) {
    const n = props.categories.length
    if (!n) return
    const i = wrap(index, n)
    select(props.categories[i].id)
    focusTab(i)
  }

  function enterPages(index: number) {
    select(props.categories[index].id)
    void nextTick(() => pageEls()[0]?.focus())
  }

  // Along the categories: down/up in the column, right/left in the row. Across into the pages: right
  // from the column, down from the row.
  function onTabKeydown(e: KeyboardEvent, index: number) {
    const n = props.categories.length
    const [next, previous, into] = inRow.value
      ? ['ArrowRight', 'ArrowLeft', 'ArrowDown']
      : ['ArrowDown', 'ArrowUp', 'ArrowRight']
    const moves: Record<string, () => void> = {
      [next]: () => moveToTab(index + 1),
      [previous]: () => moveToTab(index - 1),
      [into]: () => enterPages(index),
      Home: () => moveToTab(0),
      End: () => moveToTab(n - 1),
    }
    const move = moves[e.key]
    if (!move) return
    e.preventDefault()
    move()
  }

  // Among the pages: down/up, wrapping. Back to the categories: left beside the column, up from the
  // first page below the row.
  function onPageKeydown(e: KeyboardEvent, index: number) {
    const pages = pageEls()
    const back = () => focusTab(selectedIndex())
    const moves: Record<string, () => void> = {
      ArrowDown: () => pages[wrap(index + 1, pages.length)]?.focus(),
      ArrowUp: () =>
        inRow.value && index === 0 ? back() : pages[wrap(index - 1, pages.length)]?.focus(),
      Home: () => pages[0]?.focus(),
      End: () => pages[pages.length - 1]?.focus(),
    }
    if (!inRow.value) moves.ArrowLeft = back
    const move = moves[e.key]
    if (!move) return
    e.preventDefault()
    move()
  }

  const isCurrentCategory = (c: MenuCategory) => props.current?.category.id === c.id
  const isCurrentPage = (to: string) => props.current?.item.to === to
</script>

<template>
  <div
    ref="root"
    class="app-menu"
    @focusout="onFocusOut"
  >
    <el-button
      class="app-menu__trigger wb-bar-button wb-bar-button--icon"
      :class="{ 'is-open': isOpen }"
      :icon="isOpen ? 'times' : 'bars'"
      :aria-label="$t('shell.menu.trigger')"
      :aria-expanded="isOpen ? 'true' : 'false'"
      aria-controls="app-menu-panel"
      @click="toggle"
    />

    <Transition name="app-menu-fade">
      <div
        v-if="isOpen"
        class="app-menu__scrim"
        aria-hidden="true"
        @click="close(false)"
      />
    </Transition>

    <Transition name="app-menu-drop">
      <nav
        v-if="isOpen && selected"
        id="app-menu-panel"
        class="app-menu__panel"
        :aria-label="$t('shell.menu.label')"
      >
        <div
          class="app-menu__rail"
          role="tablist"
          :aria-orientation="inRow ? 'horizontal' : 'vertical'"
        >
          <button
            v-for="(c, index) in categories"
            :id="`app-menu-tab-${c.id}`"
            :key="c.id"
            type="button"
            role="tab"
            class="app-menu__category"
            :class="{
              'is-selected': c.id === selected.id,
              'is-current': isCurrentCategory(c),
            }"
            :aria-selected="c.id === selected.id ? 'true' : 'false'"
            aria-controls="app-menu-pages"
            :tabindex="c.id === selected.id ? 0 : -1"
            @click="select(c.id)"
            @mouseenter="hoverStart(c.id)"
            @mouseleave="cancelHover"
            @keydown="onTabKeydown($event, index)"
          >
            <span class="app-menu__tile">
              <AppIcon :name="c.icon" />
            </span>
            <span class="app-menu__text">
              <span class="app-menu__category-label">{{ $t(categoryLabelKey(c)) }}</span>
              <span class="app-menu__description">{{ $t(categoryDescriptionKey(c)) }}</span>
            </span>
          </button>
        </div>

        <div
          id="app-menu-pages"
          class="app-menu__pages"
          role="tabpanel"
          :aria-labelledby="`app-menu-tab-${selected.id}`"
        >
          <ul class="app-menu__page-list">
            <li
              v-for="(item, index) in selected.items"
              :key="item.to"
            >
              <RouterLink
                :to="item.to"
                class="app-menu__page"
                :class="{ 'is-current': isCurrentPage(item.to) }"
                :aria-current="isCurrentPage(item.to) ? 'page' : undefined"
                @click="close(false)"
                @keydown="onPageKeydown($event, index)"
              >
                <AppIcon
                  class="app-menu__page-glyph"
                  :name="item.icon"
                  fixed-width
                />
                <span class="app-menu__text">
                  <span class="app-menu__page-label">{{ $t(item.labelKey) }}</span>
                  <span class="app-menu__description">{{ $t(itemDescriptionKey(item)) }}</span>
                </span>
              </RouterLink>
            </li>
          </ul>
        </div>
      </nav>
    </Transition>
  </div>
</template>

<style scoped>
  /* ---- trigger: the shared bar button (styles/shell.css) with a larger glyph ------------- */

  .app-menu__trigger :deep(.el-icon) {
    font-size: 19px;
  }

  /* ---- scrim and panel -------------------------------------------------------------------- */

  /* Covers the page, not the bar: the bar stays usable while the menu is open. */
  .app-menu__scrim {
    position: fixed;
    inset: var(--app-bar-height, 56px) 0 0;
    z-index: 0;
    background: var(--wb-scrim);
  }

  /* Hangs from the bar's bottom-left corner (`.app-bar` is the positioned ancestor), floating a
     little below it as a rounded card rather than growing out of the bar. */
  .app-menu__panel {
    position: absolute;
    top: calc(100% + 8px);
    left: 8px;
    z-index: 1;
    display: grid;
    grid-template-columns: 19rem minmax(0, 1fr);
    width: min(46rem, calc(100vw - 16px));
    max-height: calc(100dvh - var(--app-bar-height, 56px) - 1.5rem);
    overflow: hidden;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-xl);
    background: var(--wb-menu-bg);
    box-shadow: var(--wb-menu-shadow);
    color: var(--el-text-color-primary);
  }

  .app-menu__rail {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 0.6rem;
    overflow-y: auto;
    background: var(--wb-menu-rail-bg);
  }

  .app-menu__pages {
    padding: 0.6rem;
    overflow-y: auto;
  }

  /* ---- categories ------------------------------------------------------------------------- */

  .app-menu__category {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 0.8rem;
    width: 100%;
    padding: 0.7rem 0.9rem;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition:
      background-color 0.18s ease,
      box-shadow 0.18s ease;
  }

  .app-menu__category:hover {
    background: var(--wb-menu-hover);
  }

  /* The selected category lifts off the rail as a soft card, the way a picked row does. */
  .app-menu__category.is-selected {
    background: var(--wb-menu-bg);
    box-shadow:
      0 1px 2px rgb(0 0 0 / 0.08),
      0 6px 16px rgb(0 0 0 / 0.06);
  }

  .app-menu__category:focus-visible,
  .app-menu__page:focus-visible {
    box-shadow: inset 0 0 0 2px var(--el-color-primary);
  }

  .app-menu__tile {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: var(--radius-sm);
    background: var(--wb-menu-tile-bg);
    color: var(--wb-menu-icon);
    font-size: 1.05rem;
  }

  .app-menu__text {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .app-menu__category-label {
    font-size: 0.95rem;
    font-weight: 600;
    line-height: 1.3;
  }

  .app-menu__description {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    color: var(--el-text-color-secondary);
    font-size: 0.8rem;
    line-height: 1.4;
  }

  /* "You are here": the category and the page of the current route carry the same marker. */
  .app-menu__category.is-current::before,
  .app-menu__page.is-current::before {
    content: '';
    position: absolute;
    top: 0.7rem;
    bottom: 0.7rem;
    left: 0.15rem;
    width: 3px;
    border-radius: var(--radius-pill);
    background: var(--wb-menu-marker);
  }

  /* ---- pages ------------------------------------------------------------------------------ */

  .app-menu__page-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .app-menu__page {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 0.8rem;
    padding: 0.7rem 0.9rem;
    border-radius: var(--radius-sm);
    color: inherit;
    transition: background-color 0.18s ease;
  }

  .app-menu__page:hover {
    background: var(--wb-menu-page-hover);
  }

  .app-menu__page.is-current {
    background: var(--wb-menu-current-bg);
  }

  .app-menu__page-glyph {
    flex: 0 0 auto;
    margin-top: 0.1rem;
    color: var(--wb-menu-icon);
    font-size: 1.05rem;
  }

  .app-menu__page-label {
    font-size: 0.92rem;
    font-weight: 600;
    line-height: 1.3;
  }

  /* ---- narrow screens: categories become a scrolling row above the pages ------------------- */

  @media (max-width: 720px) {
    .app-menu__panel {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
    }

    .app-menu__rail {
      flex-direction: row;
      padding: 0.6rem;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: thin;
    }

    .app-menu__category {
      flex: 0 0 auto;
      align-items: center;
      width: auto;
      padding: 0.45rem 0.8rem 0.45rem 0.5rem;
    }

    .app-menu__category .app-menu__description {
      display: none;
    }

    .app-menu__tile {
      width: 1.9rem;
      height: 1.9rem;
      font-size: 0.95rem;
    }

    .app-menu__category.is-current::before {
      top: auto;
      right: 0.8rem;
      bottom: 0.15rem;
      left: 0.8rem;
      width: auto;
      height: 3px;
    }
  }

  /* ---- motion: one short drop when it opens ----------------------------------------------- */

  .app-menu-drop-enter-active,
  .app-menu-drop-leave-active,
  .app-menu-fade-enter-active,
  .app-menu-fade-leave-active {
    transition:
      opacity 0.18s ease,
      transform 0.24s cubic-bezier(0.32, 0.72, 0, 1);
  }

  .app-menu-drop-enter-from,
  .app-menu-drop-leave-to {
    opacity: 0;
    transform: translateY(-8px) scale(0.98);
    transform-origin: top left;
  }

  .app-menu-fade-enter-from,
  .app-menu-fade-leave-to {
    opacity: 0;
  }

  @media (prefers-reduced-motion: reduce) {
    .app-menu-drop-enter-active,
    .app-menu-drop-leave-active,
    .app-menu-fade-enter-active,
    .app-menu-fade-leave-active {
      transition: none;
    }
  }
</style>
