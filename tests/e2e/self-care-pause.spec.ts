import AxeBuilder from '@axe-core/playwright'
import { getCurrentInstantMs, selfCareItemSchema } from '@planner/contracts'
import { expect, type Page, type Request, test } from '@playwright/test'

test.use({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.14' } })

async function createDailyCare(page: Page) {
  await page.goto('/today')
  await page.getByRole('tab', { name: 'Регистрация' }).click()
  await page.getByLabel('Имя').fill('Проверка паузы')
  await page
    .getByLabel('Email')
    .fill(`care-pause-${getCurrentInstantMs()}@example.test`)
  await page.getByLabel('Пароль', { exact: true }).fill('e2e-password')
  await page.getByLabel('Подтвердите пароль').fill('e2e-password')
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()
  await expect(
    page.getByRole('button', { name: 'Новая задача', exact: true }),
  ).toBeVisible()

  const read = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/self-care' && response.ok(),
  )
  await page.goto('/self-care')
  const response = await read
  const observed = await response.request().allHeaders()
  const headers = Object.fromEntries(
    [
      'authorization',
      'x-workspace-id',
      'x-actor-user-id',
      'x-client-timezone',
      'x-forwarded-for',
    ].flatMap((key) => (observed[key] ? [[key, observed[key]]] : [])),
  )
  const apiUrl = response.url().split('?')[0]!
  const created = await page.request.post(apiUrl, {
    headers,
    data: {
      title: 'Йога',
      type: 'habit',
      category: 'movement',
      icon: '🧘',
      preferredTimeOfDay: 'morning',
      scheduleRule: { repeatKind: 'daily', generateInCalendar: true },
    },
  })
  expect(created.ok()).toBe(true)
  await page.reload()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeVisible()
  return {
    apiUrl,
    headers,
    item: selfCareItemSchema.parse(await created.json()),
  }
}

test('название, описание, пауза и выполнение привычки обновляются на втором устройстве без повторного чтения', async ({
  page,
  browser,
}) => {
  const { apiUrl } = await createDailyCare(page)
  const other = await browser.newPage({
    storageState: await page.context().storageState(),
  })
  try {
    await other.goto(page.url())
    await expect(other.getByRole('heading', { name: 'Йога' })).toBeVisible()
    await page
      .getByRole('button', { name: 'Настроить заботу «Йога»' })
      .first()
      .click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Название', { exact: true }).fill('Растяжка')
    await form.getByPlaceholder('Можно оставить пустым').fill('После сна')
    const reads: string[] = []
    const trackRead = (request: Request) => {
      if (request.method() === 'GET' && request.url().startsWith(apiUrl))
        reads.push(request.url())
    }
    other.on('request', trackRead)
    await form.getByRole('button', { name: 'Сохранить' }).click()
    await other
      .getByRole('button', { name: 'Настроить заботу «Растяжка»' })
      .first()
      .click()
    await expect(other.getByPlaceholder('Можно оставить пустым')).toHaveValue(
      'После сна',
    )
    expect(reads).toEqual([])
    await other.keyboard.press('Escape')
    const done = { name: 'Выполнить: «Растяжка»' }
    await expect(other.getByRole('button', done).first()).toBeVisible()
    await page.getByRole('button', done).first().click()
    await expect(other.getByRole('button', done)).toHaveCount(0)
    expect(reads).toEqual([])
    const all = { name: 'Все заботы', exact: true }
    await page.getByRole('button', all).click()
    await other.getByRole('button', all).click()
    page.on('request', trackRead)
    await page
      .getByRole('button', { name: 'Поставить на паузу: «Растяжка»' })
      .click()
    const resume = { name: 'Возобновить: «Растяжка»' }
    await expect(other.getByRole('button', resume)).toBeVisible()
    await expect(page.getByRole('button', resume)).toBeVisible()
    expect(reads).toEqual([])
    const refreshed = [page, other].map((client) =>
      client.waitForResponse(
        (response) =>
          response.url().startsWith(apiUrl + '/plan?') && response.ok(),
      ),
    )
    await page.getByRole('button', resume).click()
    await Promise.all(refreshed)
    await expect(
      other.getByRole('button', { name: 'Поставить на паузу: «Растяжка»' }),
    ).toBeVisible()
    expect(
      reads.map((url) => new URL(url).pathname.split('/').pop()).sort(),
    ).toEqual(['dashboard', 'dashboard', 'plan', 'plan'])
  } finally {
    await other.close()
  }
})

test('сверка офлайн-паузы помещается на телефоне и сохраняет новое название', async ({
  page,
  context,
}) => {
  const { apiUrl, headers, item } = await createDailyCare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const changed = await page.request.patch(apiUrl + '/' + item.id, {
    headers,
    data: { title: 'Утренняя йога', expectedVersion: item.version },
  })
  expect(changed.ok()).toBe(true)
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Поставить на паузу: «Йога»' }).click()
  await expect(
    page.getByText('Изменения сохранены на устройстве'),
  ).toBeVisible()
  await context.setOffline(false)
  const banner = page
    .getByRole('alert')
    .filter({ hasText: 'Нужно сверить изменения' })
  await expect(banner).toBeVisible()
  const review = banner.getByRole('button', { name: 'Сверить и отправить' })
  const keep = banner.getByRole('button', { name: 'Оставить серверные' })
  for (const width of [320, 360, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(banner.getByRole('button')).toHaveCount(2)
    expect(
      await banner.evaluate((el) => {
        const text = el.querySelector('span')!.getBoundingClientRect()
        const bounds = el.getBoundingClientRect()
        return (
          el.scrollWidth <= el.clientWidth &&
          Array.from(el.querySelectorAll('button')).every((button) => {
            const box = button.getBoundingClientRect()
            return (
              box.height >= 44 &&
              box.right <= bounds.right &&
              box.left >= bounds.left &&
              (box.top >= text.bottom || box.left >= text.right)
            )
          })
        )
      }),
    ).toBe(true)
  }
  await page.setViewportSize({ width: 320, height: 568 })
  await review.focus()
  await page.keyboard.press('Tab')
  await expect(keep).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  const sent = page.waitForResponse(
    (r) => r.url().endsWith('/self-care/commands') && r.ok(),
  )
  await page.keyboard.press('Enter')
  await sent
  await expect(banner).toBeHidden()
  await page.reload()
  await page.getByRole('button', { name: 'Все заботы', exact: true }).click()
  await expect(page.getByText('На паузе', { exact: true })).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Утренняя йога' }),
  ).toBeVisible()
})

test('pauses recurring care, resumes it from All care and syncs an offline pause', async ({
  page,
  context,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await createDailyCare(page)
  await page
    .getByRole('button', { name: 'Поставить на паузу: «Йога»', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeHidden()
  await page
    .getByRole('navigation', { name: 'Разделы заботы о себе' })
    .getByRole('button', { name: 'План', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Разделы заботы о себе' })
    .getByRole('button', { name: 'Все заботы', exact: true })
    .click()
  await expect(page.getByText('На паузе', { exact: true })).toBeVisible()

  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => {
      localStorage.setItem('chaotika.color-theme', value)
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'chaotika.color-theme',
          newValue: value,
        }),
      )
    }, theme)
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true)
      await page.evaluate(async () => {
        await document.fonts.ready
        await Promise.all(
          document
            .getAnimations()
            .filter(
              (animation) =>
                animation.effect?.getTiming().iterations !== Infinity,
            )
            .map((animation) => animation.finished.catch(() => undefined)),
        )
      })
      const accessibility = await new AxeBuilder({ page })
        .include('article')
        .analyze()
      expect(
        accessibility.violations.filter((violation) =>
          ['serious', 'critical'].includes(violation.impact ?? ''),
        ),
      ).toEqual([])
      await page.screenshot({
        path: testInfo.outputPath(`paused-${theme}-${viewport.width}.png`),
        fullPage: true,
        animations: 'disabled',
      })
    }
  }

  await page
    .getByRole('button', { name: 'Возобновить: «Йога»', exact: true })
    .click()
  await expect(page.getByText('На паузе', { exact: true })).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Разделы заботы о себе' })
    .getByRole('button', { name: 'Сегодня', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath('resumed-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  })
  await context.setOffline(true)
  await page
    .getByRole('button', { name: 'Поставить на паузу: «Йога»', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeHidden()
  await expect(
    page.getByText('Изменения сохранены на устройстве'),
  ).toBeVisible()
  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByText('Изменения сохранены на устройстве')).toBeHidden({
    timeout: 15_000,
  })
  await page.reload()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeHidden()
  await page
    .getByRole('navigation', { name: 'Разделы заботы о себе' })
    .getByRole('button', { name: 'Все заботы', exact: true })
    .click()
  await expect(page.getByText('На паузе', { exact: true })).toBeVisible()
  await context.setOffline(true)
  await page
    .getByRole('button', { name: 'Возобновить: «Йога»', exact: true })
    .click()
  await expect(page.getByText('На паузе', { exact: true })).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Разделы заботы о себе' })
    .getByRole('button', { name: 'Сегодня', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeVisible()
  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByText('Изменения сохранены на устройстве')).toBeHidden({
    timeout: 15_000,
  })
  await page.reload()
  await expect(
    page.getByRole('heading', { name: 'Йога', exact: true }),
  ).toBeVisible()
  expect(errors).toEqual([])
})
