import { getTodayDate, lifeSphereRecordSchema } from '@planner/contracts'
import { expect, type Page, test } from '@playwright/test'

test.use({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.14' } })

function createE2eUser(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  return {
    displayName: `${prefix} User`,
    email: `${prefix}-${suffix}@example.test`,
    password: 'e2e-password',
    suffix,
  }
}

async function registerUser({
  displayName,
  email,
  page,
  password,
}: {
  displayName: string
  email: string
  page: Page
  password: string
}) {
  await page.goto('/today')
  await page.getByRole('tab', { name: 'Регистрация' }).click()
  await page.getByLabel('Имя').fill(displayName)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByLabel('Подтвердите пароль').fill(password)
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()

  await expect(page.getByRole('button', { name: 'Новая задача' })).toBeVisible()
}

async function openTaskComposer(page: Page) {
  await page
    .getByRole('button', { exact: true, name: 'Создать задачу' })
    .or(page.getByRole('button', { exact: true, name: 'Новая задача' }))
    .first()
    .click()
}

async function createTodayTask(page: Page, title: string) {
  await openTaskComposer(page)

  const dialog = page.getByRole('dialog', { name: 'Новая задача' })

  await dialog.getByRole('textbox', { name: 'Задача' }).fill(title)
  const timeZone = await page.evaluate(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  )
  await dialog.getByRole('button', { name: 'Указать дату' }).click()
  await dialog.getByLabel('План').fill(getTodayDate(timeZone))
  await dialog.getByRole('button', { name: 'Добавить задачу' }).click()
  await expect(page.getByText(title)).toBeVisible()
}

async function openWorkspaceActions(page: Page) {
  const button = page.getByRole('button', { name: 'Действия с workspace' })

  await expect(button).toBeVisible()

  if ((await button.getAttribute('aria-expanded')) !== 'true') {
    await button.click()
  }
}

test('keeps the personal Today flow intact after the refactor', async ({
  page,
}) => {
  const user = createE2eUser('e2e-today-refactor')
  const tomorrowTask = `Перенести завтра ${user.suffix}`
  const completedTask = `Закрыть сегодня ${user.suffix}`

  await registerUser({ ...user, page })

  await expect(page.getByText('Ресурс дня')).toBeVisible()
  await createTodayTask(page, tomorrowTask)

  await page.goto('/today?taskView=list')
  await expect(page.getByText(tomorrowTask)).toBeVisible()

  await page.goto('/today')
  await expect(
    page.getByRole('button', { name: 'Показать задачи плитками' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Показать задачи плитками' }).click()

  await page
    .getByRole('button', { name: `Действия с задачей ${tomorrowTask}` })
    .click()
  const scheduleSaved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+\/schedule$/.test(
        new URL(response.url()).pathname,
      ) &&
      response.ok(),
  )
  await page.getByRole('menuitem', { name: 'На завтра' }).click()
  await scheduleSaved

  const tomorrowSection = page
    .getByRole('button', { exact: true, name: 'Завтра' })
    .locator('xpath=ancestor::section[1]')

  await expect(tomorrowSection.getByText(tomorrowTask)).toBeVisible()

  await createTodayTask(page, completedTask)

  const todaySection = page
    .getByRole('button', { exact: true, name: 'Сегодня' })
    .locator('xpath=ancestor::section[1]')

  await todaySection
    .getByRole('article')
    .filter({ hasText: completedTask })
    .getByRole('button', { name: 'Завершить задачу' })
    .click()

  const doneTodayToggle = page.getByRole('button', {
    exact: true,
    name: 'Выполнено сегодня',
  })

  await expect(doneTodayToggle).toBeVisible()

  if ((await doneTodayToggle.getAttribute('aria-expanded')) !== 'true') {
    await doneTodayToggle.click()
  }

  await expect(page.getByText(completedTask)).toBeVisible()

  await page.getByRole('button', { name: 'Открыть ресурс дня' }).click()
  const preferencesSaved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/api/v1/preferences' &&
      response.ok(),
  )
  await page.getByRole('button', { name: /Минимум/ }).click()
  await preferencesSaved
  await page.reload()
  await page.getByRole('button', { name: 'Открыть ресурс дня' }).click()
  await expect(page.getByRole('button', { name: /Минимум/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
})

async function openScrolledToday(
  page: Page,
  viewport: { width: number; height: number },
  { delaySpheres = false } = {},
) {
  const read = page.waitForRequest(
    (request) => new URL(request.url()).pathname === '/api/v1/tasks/read-model',
  )
  await registerUser({ ...createE2eUser('today-scroll'), page })
  const request = await read
  const observed = await request.allHeaders()
  const headers = Object.fromEntries(
    [
      'authorization',
      'x-workspace-id',
      'x-actor-user-id',
      'x-client-timezone',
    ].flatMap((key) => (observed[key] ? [[key, observed[key]]] : [])),
  )
  const url = new URL('/api/v1/tasks', request.url()).href
  const plannedDate = getTodayDate(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  )
  let sphereId: string | undefined
  if (delaySpheres) {
    const result = await page.request.post(new URL('life-spheres', url).href, {
      headers,
      data: { name: 'Дом' },
    })
    sphereId = lifeSphereRecordSchema.parse(await result.json()).id
  }
  // Mixed heights above the viewport exercise text wrapping in both layouts.
  for (let i = 0; i < 60; i++) {
    const result = await page.request.post(url, {
      headers,
      data: {
        title: `Задача ${i} — проверить результаты перед отправкой на согласование`,
        note: 'Текст задачи '.repeat(i % 7),
        plannedDate,
        project: sphereId ? 'Дом' : '',
        projectId: sphereId,
        sphereId,
        resource: -1,
      },
    })
    expect(result.status()).toBe(201)
  }
  const cards = page.locator('main article')
  const card = cards.nth(42)
  const position = () =>
    card.evaluate(async (element) => {
      // Let layout and both observers settle before checking the final frame.
      await document.fonts.ready
      for (let i = 0; i < 6; i++) {
        await new Promise<number>(requestAnimationFrame)
      }
      return element.getBoundingClientRect().top
    })
  await page.setViewportSize(viewport)
  if (delaySpheres) {
    await page.route('**/api/v1/life-spheres', async (route) => {
      // Let the cards settle without their sphere icons first.
      await position()
      await route.continue()
    })
  }
  await page.reload()
  await expect(cards).toHaveCount(60)
  if (delaySpheres) {
    await expect(cards.locator('[class*="projectIcon"]')).toHaveCount(60)
  }
  await card.evaluate((element) => element.scrollIntoView({ block: 'center' }))
  const start = await position()
  await expect(card).toBeInViewport()
  return { card, position, start }
}

test('после поворота экрана туда и обратно карточка остаётся на месте', async ({
  page,
}) => {
  const portrait = { width: 390, height: 844 }
  const { position, start } = await openScrolledToday(page, portrait)
  // На первой смене ширины браузер заново измеряет даже дальние карточки.
  // Проверяем объём работы без зависимости от скорости машины в CI.
  const offscreen = page.locator('main article[data-measured]').first()
  await expect(offscreen).toBeAttached()
  await expect(offscreen).not.toHaveCSS('display', 'grid')
  for (let i = 0; i < 4; i++) {
    await page.setViewportSize({ width: 844, height: 390 })
    await position()
    await page.setViewportSize(portrait)
    expect(Math.abs((await position()) - start)).toBeLessThan(1)
  }

  const header = page.getByRole('button', { name: 'Сегодня', exact: true })
  const firstTask = page.locator('main article').first()
  for (const action of ['Enter', 'щелчок мышью']) {
    await test.step(`быстрый ${action} → Tab переводит фокус на первую задачу`, async () => {
      await header.click()
      await expect(header).toHaveAttribute('aria-expanded', 'false')
      if (action === 'Enter') {
        await header.press('Enter')
      } else {
        await header.click()
      }
      // Tab must find the first task even while expansion is pending.
      await page.keyboard.press('Tab')
      await expect(
        firstTask.getByRole('button', { name: /Открыть карточку задачи/ }),
      ).toBeFocused()
    })
  }

  await test.step('Tab после двойного щелчка оставляет раздел свёрнутым', async () => {
    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'false')
    await header.dblclick()
    await page.keyboard.press('Tab')
    await expect(header).toHaveAttribute('aria-expanded', 'false')
  })
})

test('если сферы пришли после задач, поворот сохраняет позицию карточки', async ({
  page,
}) => {
  const landscape = { width: 844, height: 390 }
  const { position, start } = await openScrolledToday(page, landscape, {
    delaySpheres: true,
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await position()
  await page.setViewportSize(landscape)
  expect(Math.abs((await position()) - start)).toBeLessThan(1)
})

test('при переходе с планшетной ширины на мобильную список не прокручивается повторно', async ({
  page,
}) => {
  const tablet = { width: 768, height: 1024 }
  const { position, start } = await openScrolledToday(page, tablet)
  const scrollTop = () =>
    page.locator('[class*="taskScroll_"]').evaluate((list) => list.scrollTop)
  const initialScroll = await scrollTop()
  expect(initialScroll).toBeGreaterThan(0)

  await page.setViewportSize({ width: 530, height: tablet.height })
  await position()
  // Text can wrap differently, but the list must keep its scroll offset.
  expect(Math.abs((await scrollTop()) - initialScroll)).toBeLessThan(1)
  await page.setViewportSize(tablet)
  expect(Math.abs((await position()) - start)).toBeLessThan(1)
})

test('после прокрутки и сужения окна кнопки задачи остаются видны', async ({
  page,
}) => {
  const { card, position } = await openScrolledToday(page, {
    width: 1280,
    height: 800,
  })
  await page.setViewportSize({ width: 900, height: 800 })
  await position()
  // Clicking first would let Playwright scroll hidden buttons into view.
  await expect(
    card.getByRole('button', { name: 'Завершить задачу' }),
  ).toBeInViewport({ ratio: 1 })
  await expect(
    card.getByRole('button', { name: /Действия с задачей/ }),
  ).toBeInViewport({ ratio: 1 })
})

test('keeps shared Today free of personal resource and self-care blocks', async ({
  page,
}) => {
  const user = createE2eUser('e2e-today-shared')
  const workspaceName = `Today workspace ${user.suffix}`
  const taskTitle = `Общая задача ${user.suffix}`

  await registerUser({ ...user, page })

  await page.goto('/more')
  await openWorkspaceActions(page)
  await page.getByRole('button', { name: 'Создать пространство' }).click()
  await page.getByLabel('Название').fill(workspaceName)
  await page.getByRole('button', { name: 'Создать', exact: true }).click()
  await expect(page.getByRole('heading', { name: workspaceName })).toBeVisible()

  await page.goto('/today')

  await expect(page.getByText('Ресурс дня')).toHaveCount(0)
  await createTodayTask(page, taskTitle)
  await expect(page.getByText(taskTitle)).toBeVisible()
  await expect(
    page.getByRole('button', { exact: true, name: 'Сегодня' }),
  ).toBeVisible()
})

test('keeps Today tasks usable while supplementary sources fail and recover independently', async ({
  page,
}, testInfo) => {
  const user = createE2eUser('e2e-today-source-recovery')
  const taskTitle = `Доступная задача ${user.suffix}`
  const recoveredSources = new Set<string>()
  const failedSources = new Set<string>()
  const requestedSources = new Set<string>()
  let releaseSourceResponses = () => {}
  let sourceResponseGate: Promise<void>

  function pauseSourceResponses() {
    sourceResponseGate = new Promise<void>((resolve) => {
      releaseSourceResponses = resolve
    })
  }

  pauseSourceResponses()

  function sourceKey(url: URL): string | null {
    if (
      url.pathname === '/api/v1/chaos-inbox' &&
      url.searchParams.get('kind') === 'shopping'
    ) {
      return 'shopping'
    }
    if (url.pathname === '/api/v1/cleaning/today') return 'cleaning'
    if (url.pathname === '/api/v1/self-care/dashboard') {
      return `care:${url.searchParams.get('date')}`
    }
    return null
  }

  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const key = sourceKey(new URL(request.url()))
    if (request.method() === 'GET' && key) {
      requestedSources.add(key)
      await sourceResponseGate
      if (!recoveredSources.has(key)) {
        failedSources.add(key)
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Temporary source outage' }),
        })
        return
      }
    }
    await route.continue()
  })

  await registerUser({ ...user, page })

  const labels = ['Покупки', 'Уборка', 'Забота на сегодня', 'Забота на завтра']
  const notice = page.getByRole('status').filter({ hasText: 'Не обновились:' })
  const retry = page.getByRole('button', { name: 'Повторить', exact: true })
  await expect.poll(() => requestedSources.size).toBe(4)
  await expect(notice).toHaveCount(0)
  await expect(
    page.getByText(/Загружаем:|Обновляем данные|Восстанавливаем данные/),
  ).toHaveCount(0)
  await expect(retry).toHaveCount(0)

  releaseSourceResponses()
  await expect(notice).toHaveCount(1)
  await expect(notice).toContainText(`Не обновились: ${labels.join(', ')}.`)
  await expect(retry).toBeEnabled()

  await createTodayTask(page, taskTitle)
  const task = page.getByRole('article').filter({ hasText: taskTitle })
  await expect(
    task.getByRole('button', { name: 'Завершить задачу' }),
  ).toBeEnabled()
  await page.screenshot({
    path: testInfo.outputPath('td09-source-errors.png'),
    fullPage: true,
  })

  const careKeys = [...failedSources]
    .filter((key) => key.startsWith('care:'))
    .sort()
  expect(careKeys).toHaveLength(2)
  const sources = [
    { key: 'shopping', label: labels[0]!, empty: 'Покупки: список пуст.' },
    {
      key: 'cleaning',
      label: labels[1]!,
      empty: 'Уборка: на сегодня задач нет.',
    },
    {
      key: careKeys[0]!,
      label: labels[2]!,
      empty: 'Забота на сегодня: активных задач нет.',
    },
    {
      key: careKeys[1]!,
      label: labels[3]!,
      empty: 'Забота на завтра: активных задач нет.',
    },
  ]

  for (const [index, source] of sources.entries()) {
    recoveredSources.add(source.key)
    pauseSourceResponses()
    const requested = page.waitForRequest(
      (request) =>
        request.method() === 'GET' &&
        sourceKey(new URL(request.url())) === source.key,
    )
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        sourceKey(new URL(response.url())) === source.key &&
        response.ok(),
    )
    await retry.click()
    await requested
    await expect(notice).toHaveCount(0)
    await expect(retry).toHaveCount(0)
    await expect(task).toBeVisible()
    releaseSourceResponses()
    await refreshed
    await expect(page.getByText(source.empty, { exact: true })).toHaveCount(0)
    await expect(task).toBeVisible()
    const pendingLabels = sources
      .slice(index + 1)
      .map((pending) => pending.label)
    if (pendingLabels.length > 0) {
      await expect(notice).toHaveCount(1)
      await expect(notice).toContainText(
        `Не обновились: ${pendingLabels.join(', ')}.`,
      )
      await expect(retry).toBeEnabled()
    } else {
      await expect(notice).toHaveCount(0)
      await expect(retry).toHaveCount(0)
    }
  }

  await page.screenshot({
    path: testInfo.outputPath('td09-source-recovered.png'),
    fullPage: true,
  })
  const completed = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+\/status$/.test(
        new URL(response.url()).pathname,
      ) &&
      response.ok(),
  )
  await task.getByRole('button', { name: 'Завершить задачу' }).click()
  await completed
  await expect(
    page.getByRole('button', { name: 'Выполнено сегодня', exact: true }),
  ).toBeVisible()
})
