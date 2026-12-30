import { expect, type Page, test } from '@playwright/test'

test.use({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.12' } })

async function registerUser(page: Page, suffix: string) {
  await page.goto('/today')
  await page.getByRole('tab', { name: 'Регистрация' }).click()
  await page.getByLabel('Имя').fill('Повторная покупка')
  await page
    .getByLabel('Email')
    .fill(`e2e-shopping-repeat-${suffix}@example.test`)
  await page.getByLabel('Пароль', { exact: true }).fill('e2e-password')
  await page.getByLabel('Подтвердите пароль').fill('e2e-password')
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()
  await expect(page.getByRole('button', { name: 'Новая задача' })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
}

test('skips distant shopping rows on navigation without moving the end of the list', async ({
  page,
}) => {
  const read = page.waitForRequest('**/api/v1/tasks/read-model*')
  await registerUser(page, `navigation-${Date.now()}`)
  const request = await read
  const observed = await request.allHeaders()
  const headers = Object.fromEntries(
    ['authorization', 'x-workspace-id', 'x-actor-user-id'].flatMap((key) =>
      observed[key] ? [[key, observed[key]]] : [],
    ),
  )
  const result = await page.request.post(
    new URL('/api/v1/chaos-inbox', request.url()).href,
    {
      headers,
      data: {
        items: Array.from({ length: 100 }, (_, i) => ({
          kind: 'shopping',
          text: `Покупка ${i}`,
        })),
      },
    },
  )
  expect(result.status()).toBe(201)
  await page.reload()
  // Match a warm transition from Today, after the newly seeded list arrives.
  await expect(page.getByText('100 покупок', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Покупки', exact: true }).click()
  const active = page.getByRole('region', { name: 'Актуальные покупки' })
  const labels = active.locator('label')
  await expect(labels).toHaveCount(100)
  const last = labels.last()
  const rendered = () =>
    last.evaluate((label) =>
      label.checkVisibility({ contentVisibilityAuto: true }),
    )
  await expect.poll(rendered).toBe(false)
  const height = () => active.evaluate((panel) => panel.scrollHeight)
  const before = await height()

  // Scroll past the initial rows before switching to two columns and back.
  await labels
    .nth(42)
    .evaluate((label) => label.scrollIntoView({ block: 'center' }))
  await expect(labels.nth(42)).toBeInViewport()
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(active).toHaveCSS('overflow-y', 'auto')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(active).toHaveCSS('overflow-y', 'visible')
  // A locator click could scroll horizontally and conceal an overflow.
  for (const name of [/Добавить в избранное/, /Пометить срочным/, /Удалить/]) {
    await expect(active.getByRole('button', { name }).first()).toBeInViewport({
      ratio: 1,
    })
  }
  expect(await height()).toBe(before)

  await last.evaluate((label) => label.scrollIntoView({ block: 'end' }))
  await expect.poll(rendered).toBe(true)
  await expect(last).toBeInViewport()
  expect(await height()).toBe(before)
  await page.getByRole('link', { name: 'Сегодня', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Новая задача' })).toBeVisible()
})

test('keeps the chosen category when buying the same item again on mobile', async ({
  page,
}) => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const title = `Молоко ${suffix}`
  await registerUser(page, suffix)
  await page.goto('/shopping')
  await page.getByPlaceholder('Добавить покупку').fill(title)
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/chaos-inbox' &&
      response.ok(),
  )
  await page.getByRole('button', { name: 'Добавить покупку' }).click()
  await created
  const active = page.getByRole('region', { name: 'Актуальные покупки' })
  await expect(active.getByText(title, { exact: true })).toBeVisible()
  await expect(active.getByLabel('Тип: Прочее')).toBeVisible()

  const completed = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname.startsWith('/api/v1/chaos-inbox/') &&
      response.ok(),
  )
  await active.getByText(title, { exact: true }).click()
  await completed
  await page.reload()
  await expect(
    page.getByRole('region', { name: 'Купленные покупки' }).getByText(title),
  ).toBeVisible()

  await page.getByPlaceholder('Добавить покупку').fill(title)
  await page.getByRole('button', { name: 'Выбрать вид: Продукты' }).click()
  const reactivated = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname.startsWith('/api/v1/chaos-inbox/') &&
      response.ok(),
  )
  await page.getByRole('button', { name: 'Добавить покупку' }).click()
  const response = await reactivated
  expect(await response.json()).toMatchObject({
    shoppingCategory: 'groceries',
    status: 'new',
  })
  await page.getByRole('button', { name: 'Продукты', exact: true }).click()
  await page.reload()
  await expect(active.getByText(title, { exact: true })).toBeVisible()
  await expect(active.getByLabel('Тип: Продукты')).toBeVisible()
  await expect(active.getByText(title, { exact: true })).toHaveCount(1)
})
