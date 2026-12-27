import { generateUuidV7 } from '@planner/contracts'
import { expect, type Page, test } from '@playwright/test'

test.use({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.13' } })

async function register(page: Page) {
  await page.goto('/today')
  await page.getByRole('tab', { name: 'Регистрация' }).click()
  await page.getByLabel('Имя').fill('Проверка обращений')
  await page
    .getByLabel('Email')
    .fill('feedback-' + generateUuidV7() + '@example.test')
  await page.getByLabel('Пароль', { exact: true }).fill('e2e-password')
  await page.getByLabel('Подтвердите пароль').fill('e2e-password')
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()
  await expect(
    page.getByRole('button', { name: 'Новая задача', exact: true }),
  ).toBeVisible()
}

test('обратная связь сохраняет черновик без сети и повторяет отправку с тем же номером', async ({
  page,
  context,
}) => {
  await register(page)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/more')
  const link = page
    .getByRole('region', { name: 'Разделы' })
    .getByRole('link', { name: 'Обратная связь' })
  await link.click()
  const form = page.getByRole('region', { name: 'Обратная связь' })
  const button = (name: string) =>
    form.getByRole('button', { name, exact: true })
  await expect(button('Ошибка')).toBeFocused()
  expect(await button('Ошибка').evaluate((b) => b.clientHeight)).toBeLessThan(
    55,
  )
  await button('Отправить').click()
  const field = form.getByRole('textbox')
  await expect(field).toBeFocused()
  await expect(form.getByRole('alert')).toHaveText('Введите сообщение.')
  await form.getByRole('checkbox').check()
  await button('Идея').click()
  await expect(form.getByRole('checkbox')).toHaveCount(0)
  await field.fill('Показать прогресс')
  await context.setOffline(true)
  await button('Сохранить черновик').click()
  await expect(form.getByText('Черновик сохранён')).toBeVisible()
  await context.setOffline(false)
  await page.keyboard.press('Escape')
  await expect(link).toBeFocused()
  await link.click()
  await page.reload()
  await expect(field).toHaveValue('Показать прогресс')
  const receipts: unknown[] = []
  const payloads: unknown[] = []
  await page.route('**/api/v1/feedback', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    payloads.push(route.request().postDataJSON())
    const response = await route.fetch()
    receipts.push(await response.json())
    if (receipts.length === 1) return route.abort('failed')
    await route.fulfill({ response })
  })
  await button('Отправить').click()
  await expect(form.getByRole('alert')).toContainText('Не удалось подтвердить')
  await expect(field).toHaveValue('Показать прогресс')
  await field.fill('Показать прогресс ')
  await page.reload()
  await expect(field).toHaveValue('Показать прогресс ')
  await field.fill('Другая идея')
  await page.reload()
  await expect(field).toHaveValue('Другая идея')
  await field.fill('Показать прогресс')
  await button('Отправить').click()
  await expect(form.getByText('Спасибо за сообщение!')).toBeVisible()
  expect(payloads).toHaveLength(2)
  expect(payloads[1]).toEqual(payloads[0])
  expect(payloads[0]).toEqual({
    category: 'idea',
    message: 'Показать прогресс',
    mutationId: expect.any(String),
  })
  expect(receipts[0]).toEqual({ number: expect.any(Number) })
  expect(receipts[1]).toEqual(receipts[0])
  await button('Написать ещё').click()
  await expect(field).toHaveValue('')
  await expect(field).toBeFocused()
  await button('Идея').click()
  await field.fill('Показать прогресс')
  await button('Отправить').click()
  await expect(form.getByText('Спасибо за сообщение!')).toBeVisible()
  expect(receipts[2]).toEqual({ number: expect.any(Number) })
  expect(receipts[2]).not.toEqual(receipts[0])
  await button('Написать ещё').click()
  // The submit in a stale tab must never overwrite or clear a newer draft.
  await field.fill('Первая версия')
  const other = await context.newPage()
  try {
    await other.goto('/more/feedback')
    const stale = other.getByRole('region', { name: 'Обратная связь' })
    await expect(stale.getByRole('textbox')).toHaveValue('Первая версия')
    await context.setOffline(true)
    await field.fill('Подробности из основной вкладки')
    await button('Сохранить черновик').click()
    await expect(form.getByText('Черновик сохранён')).toBeVisible()
    await context.setOffline(false)
    await stale.getByRole('button', { name: 'Отправить' }).click()
    await expect(stale.getByText('Спасибо за сообщение!')).toBeVisible()
    await expect(stale.getByRole('status')).not.toContainText('Ответ придёт')
    await page.reload()
    await expect(field).toHaveValue('Подробности из основной вкладки')
  } finally {
    await other.close()
  }
})

test('две вкладки сохраняют один номер после изменения черновика до первой отправки', async ({
  page,
  context,
}) => {
  await register(page)
  await page.goto('/more/feedback')
  const text = 'Пропали показания'
  const form = (tab: Page) =>
    tab.getByRole('region', { name: 'Обратная связь' })
  const send = (tab: Page) =>
    form(tab).getByRole('button', { name: 'Отправить', exact: true }).click()
  await form(page).getByRole('textbox').fill(text)
  const other = await context.newPage()
  const receipts: unknown[] = []
  await context.route('**/api/v1/feedback', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    receipts.push(await response.json())
    if (receipts.length === 1) return route.abort('failed')
    await route.fulfill({ response })
  })
  await other.goto('/more/feedback')
  const field = form(other).getByRole('textbox')
  await expect(field).toHaveValue(text)
  await field.fill(text + ' газа')
  await send(page)
  await expect(form(page).getByRole('alert')).toContainText(
    'Не удалось подтвердить',
  )
  await other.reload()
  await expect(field).toHaveValue(text + ' газа')
  await field.fill(text)
  await send(other)
  await expect(form(other).getByText('Спасибо за сообщение!')).toBeVisible()
  expect(receipts[0]).toEqual({ number: expect.any(Number) })
  expect(receipts[1]).toEqual(receipts[0])
  await form(other).getByRole('button', { name: 'Написать ещё' }).click()
  await field.fill(text)
  await send(other)
  await expect(form(other).getByText('Спасибо за сообщение!')).toBeVisible()
  expect(receipts[2]).not.toEqual(receipts[0])
})
