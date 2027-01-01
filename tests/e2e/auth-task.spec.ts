import {
  addDateDays,
  getDateDayOfMonth,
  getIsoWeekStartDate,
} from '@planner/contracts'
import { expect, type Page, test } from '@playwright/test'

test.use({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.12' } })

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

async function expectComposerLayout(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Новая задача' })
  const panel = dialog.locator('form')
  const heading = dialog.getByRole('heading', { name: 'Новая задача' })
  const titleField = dialog.getByRole('textbox', { name: 'Задача' })
  const planField = dialog.getByLabel('План')

  await expect(dialog).toBeVisible()
  await expect(titleField).toBeVisible()
  await expect(planField).toBeHidden()
  await dialog.getByRole('button', { name: 'Указать дату' }).click()
  await expect(planField).toBeVisible()

  const [headingBox, titleBox, planBox, panelBox] = await Promise.all([
    heading.boundingBox(),
    titleField.boundingBox(),
    planField.boundingBox(),
    panel.boundingBox(),
  ])

  expect(headingBox).not.toBeNull()
  expect(titleBox).not.toBeNull()
  expect(planBox).not.toBeNull()
  expect(panelBox).not.toBeNull()

  if (!headingBox || !titleBox || !planBox || !panelBox) {
    return
  }

  expect(titleBox.y).toBeGreaterThan(headingBox.y + headingBox.height)
  expect(titleBox.y).toBeLessThan(planBox.y)
  expect(panelBox.x).toBeGreaterThanOrEqual(0)
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(
    page.viewportSize()!.width + 1,
  )
}

async function openTaskComposer(page: Page) {
  await page
    .getByRole('button', { exact: true, name: 'Создать задачу' })
    .or(page.getByRole('button', { exact: true, name: 'Новая задача' }))
    .first()
    .click()
}

async function openWorkspaceActions(page: Page) {
  const workspaceActionsButton = page.getByRole('button', {
    name: 'Действия с workspace',
  })

  await expect(workspaceActionsButton).toBeVisible()

  if ((await workspaceActionsButton.getAttribute('aria-expanded')) !== 'true') {
    await workspaceActionsButton.click()
  }

  await expect(workspaceActionsButton).toHaveAttribute('aria-expanded', 'true')
}

test('registers a user and creates a task through the app shell', async ({
  page,
}) => {
  const user = createE2eUser('e2e-task')
  const taskTitle = `E2E task ${user.suffix}`
  const updatedTaskTitle = `${taskTitle} updated`

  await registerUser({ ...user, page })

  await openTaskComposer(page)
  const createTaskDialog = page.getByRole('dialog', { name: 'Новая задача' })

  await createTaskDialog
    .getByRole('textbox', { name: 'Задача' })
    .fill(taskTitle)
  await createTaskDialog
    .getByRole('button', { name: 'Добавить задачу' })
    .click()

  await expect(page.getByText(taskTitle)).toBeVisible()

  await page
    .getByRole('button', { name: `Действия с задачей ${taskTitle}` })
    .click()
  await page.getByRole('menuitem', { name: 'Редактировать' }).click()

  const editTaskDialog = page.getByRole('dialog')

  await editTaskDialog
    .getByRole('textbox', { name: 'Задача' })
    .fill(updatedTaskTitle)
  const updated = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+$/.test(new URL(response.url()).pathname) &&
      response.ok(),
  )
  const updateRefreshed = updated.then(() =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/tasks/read-model' &&
        response.ok(),
    ),
  )
  await editTaskDialog.getByRole('button', { name: 'Сохранить' }).click()
  await updateRefreshed

  await expect(page.getByText(updatedTaskTitle)).toBeVisible()

  const completed = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+\/status$/.test(
        new URL(response.url()).pathname,
      ) &&
      response.ok(),
  )
  const completionRefreshed = completed.then(() =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/tasks/read-model' &&
        response.ok(),
    ),
  )
  await page.getByRole('button', { name: 'Завершить задачу' }).click()
  await completionRefreshed
  const doneTodayToggle = page.getByRole('button', {
    exact: true,
    name: 'Выполнено сегодня',
  })

  await expect(doneTodayToggle).toBeVisible()

  if ((await doneTodayToggle.getAttribute('aria-expanded')) !== 'true') {
    await doneTodayToggle.click()
  }

  const doneTodaySection = doneTodayToggle.locator('xpath=ancestor::section[1]')

  await expect(
    doneTodaySection.getByText(updatedTaskTitle, { exact: true }),
  ).toBeVisible()
  await doneTodaySection
    .getByRole('button', { name: `Действия с задачей ${updatedTaskTitle}` })
    .click()
  await doneTodaySection.getByRole('menuitem', { name: 'Удалить' }).click()

  await expect(page.getByText(updatedTaskTitle)).toBeHidden()
})

test('keeps calendar ghosts aligned with the real successor after changing the repeat interval', async ({
  page,
}, testInfo) => {
  await registerUser({ ...createE2eUser('e2e-recurrence'), page })
  await openTaskComposer(page)
  const title = 'Тестовая задача с повтором'
  const composer = page.getByRole('dialog', { name: 'Новая задача' })
  await composer.getByRole('textbox', { name: 'Задача' }).fill(title)
  await composer.getByRole('button', { name: 'Сегодня', exact: true }).click()
  const today = await composer.getByLabel('План').inputValue()
  await composer.getByLabel('Повторять задачу').check()
  await composer.getByLabel('Каждые').fill('2')
  await composer.getByRole('button', { name: 'Добавить задачу' }).click()
  await page
    .getByRole('button', { name: `Действия с задачей ${title}` })
    .click()
  await page.getByRole('menuitem', { name: 'Редактировать' }).click()

  const editor = page.getByRole('dialog', { name: 'Редактировать задачу' })
  await expect(editor.getByLabel('Каждые')).toHaveValue('2')
  await editor.getByLabel('План').fill(addDateDays(today, 3))
  await editor.getByLabel('Каждые').fill('5')
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+$/.test(new URL(response.url()).pathname),
  )
  await editor
    .getByRole('button', { name: 'Сохранить', exact: true })
    .first()
    .click()
  const response = await saved
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject({
    plannedDate: addDateDays(today, 3),
    recurrence: { frequency: 'daily', interval: 5, startDate: today },
  })
  await expect(editor).toBeHidden()

  await page.goto('/calendar?calendarView=schedule')
  const schedule = page.getByRole('region', { name: 'Расписание', exact: true })
  const day = (offset: number) =>
    schedule.getByRole('region').filter({
      has: page.getByText(
        String(getDateDayOfMonth(addDateDays(today, offset))),
        { exact: true },
      ),
    })
  const real = { name: `Открыть задачу ${title}`, exact: true }
  const ghost = { name: `Будущий повтор задачи ${title}`, exact: true }

  await expect(day(3).getByRole('button', real)).toBeVisible()
  await expect(day(8).getByRole('button', ghost)).toBeVisible()
  await expect(day(13).getByRole('button', ghost)).toBeVisible()
  await expect(schedule.getByRole('button', ghost)).toHaveCount(2)

  await day(3).getByRole('button', real).click()
  const completed = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname.endsWith('/status') &&
      response.ok(),
  )
  await page
    .getByRole('dialog', { name: 'Карточка задачи' })
    .getByRole('button', { name: 'Завершить задачу' })
    .click()
  await completed
  await page.reload()
  await expect(day(8).getByRole('button', real)).toBeVisible()
  await expect(day(13).getByRole('button', ghost)).toBeVisible()
  await expect(schedule.getByRole('button', ghost)).toHaveCount(1)
  await page.goto('/calendar?calendarView=week')
  const nextGhostDate = addDateDays(today, 13)
  for (
    let week = getIsoWeekStartDate(today);
    week < getIsoWeekStartDate(nextGhostDate);
    week = addDateDays(week, 7)
  ) {
    await page.getByRole('button', { name: 'Следующий период' }).click()
  }
  const weekView = page.getByRole('region', { name: 'Неделя', exact: true })
  const ghostDay = weekView.getByRole('group', {
    name: new RegExp(`^Без времени, .* ${getDateDayOfMonth(nextGhostDate)} `),
  })
  await expect(ghostDay.getByRole('button', ghost)).toBeVisible()
  await weekView.screenshot({ path: testInfo.outputPath('recurring-week.png') })
})

test('keeps desktop chain notification actions clickable', async ({ page }) => {
  const renderErrors: string[] = []
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      message.text().includes('Cannot update a component')
    ) {
      renderErrors.push(message.text())
    }
  })
  const user = createE2eUser('e2e-task-chain-notice')
  const taskTitle = `E2E chain task ${user.suffix}`

  await registerUser({ ...user, page })
  await openTaskComposer(page)

  const createTaskDialog = page.getByRole('dialog', { name: 'Новая задача' })
  await createTaskDialog
    .getByRole('textbox', { name: 'Задача' })
    .fill(taskTitle)
  await createTaskDialog
    .getByRole('button', { name: 'Добавить задачу' })
    .click()

  await page
    .getByRole('button', { name: `Действия с задачей ${taskTitle}` })
    .click()
  await page
    .getByRole('menuitem', { exact: true, name: 'Создать следующий этап' })
    .click()

  const nextStageDialog = page.getByRole('dialog', {
    name: 'Создать следующий этап',
  })
  await nextStageDialog.getByRole('button', { name: 'Создать' }).click()

  const notification = page.getByRole('status').filter({
    has: page.getByRole('button', { name: 'Закрыть уведомление' }),
  })
  await expect(notification).toContainText('Следующий этап создан')
  await notification
    .getByRole('button', { name: 'Закрыть уведомление' })
    .click()
  await expect(notification).toBeHidden()

  const firstStageCard = page
    .getByRole('article')
    .filter({ hasText: taskTitle })
    .filter({ hasText: '1/2' })
  await expect(firstStageCard).toBeVisible()
  await firstStageCard.getByRole('button', { name: 'Завершить задачу' }).click()
  await expect(notification).toContainText('Этап выполнен')

  await notification
    .getByRole('button', { name: 'Создать следующий этап' })
    .click()
  await expect(nextStageDialog).toBeVisible()
  await nextStageDialog.getByRole('button', { name: 'Закрыть' }).last().click()

  const chainCloseResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/api\/v1\/tasks\/[^/]+\/chain\/close$/.test(
        new URL(response.url()).pathname,
      ),
  )
  await notification.getByRole('button', { name: 'Завершить цепочку' }).click()
  expect((await chainCloseResponse).ok()).toBe(true)
  await expect(notification).toContainText('Цепочка завершена')
  await notification
    .getByRole('button', { name: 'Закрыть уведомление' })
    .click()
  await expect(notification).toBeHidden()
  expect(renderErrors).toEqual([])
})

test('creates and edits one task offline despite repeated submits', async ({
  context,
  page,
}) => {
  const user = createE2eUser('e2e-task-offline-submit')
  const taskTitle = `E2E offline task ${user.suffix}`
  const updatedTaskTitle = `${taskTitle} updated`

  await registerUser({ ...user, page })
  await openTaskComposer(page)
  await expect(page.getByRole('dialog', { name: 'Новая задача' })).toBeVisible()
  await page.getByRole('button', { exact: true, name: 'Закрыть' }).click()
  await context.setOffline(true)
  await openTaskComposer(page)

  const createDialog = page.getByRole('dialog', { name: 'Новая задача' })
  await createDialog.getByRole('textbox', { name: 'Задача' }).fill(taskTitle)

  await createDialog.locator('form').evaluate((form: HTMLFormElement) => {
    form.requestSubmit()
    form.requestSubmit()
  })

  await expect(createDialog).toBeHidden({ timeout: 2_000 })
  await expect(page.getByText(taskTitle, { exact: true })).toHaveCount(1)

  await page
    .getByRole('button', { name: `Действия с задачей ${taskTitle}` })
    .click()
  await page.getByRole('menuitem', { name: 'Редактировать' }).click()

  const editDialog = page.getByRole('dialog', {
    name: 'Редактировать задачу',
  })
  await editDialog
    .getByRole('textbox', { name: 'Задача' })
    .fill(updatedTaskTitle)
  await editDialog.locator('form').evaluate((form: HTMLFormElement) => {
    form.requestSubmit()
    form.requestSubmit()
  })

  await expect(editDialog).toBeHidden({ timeout: 2_000 })
  await expect(page.getByText(taskTitle, { exact: true })).toHaveCount(0)
  await expect(page.getByText(updatedTaskTitle, { exact: true })).toHaveCount(1)

  const createSynced = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/tasks' &&
      response.status() === 201,
  )
  const updateSynced = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      /^\/api\/v1\/tasks\/[^/]+$/.test(new URL(response.url()).pathname) &&
      response.ok(),
  )

  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await Promise.all([createSynced, updateSynced])

  await page.reload()
  await expect(page.getByText(taskTitle, { exact: true })).toHaveCount(0)
  await expect(page.getByText(updatedTaskTitle, { exact: true })).toHaveCount(1)
})

test('deletes the current account from profile after email confirmation', async ({
  page,
}) => {
  const user = createE2eUser('e2e-account-deletion')

  await registerUser({ ...user, page })
  await page.goto('/profile')

  await expect(
    page.getByRole('heading', { name: 'Удаление аккаунта' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Удалить аккаунт' }).click()

  const dialog = page.getByRole('alertdialog', {
    name: `Удалить аккаунт ${user.displayName}?`,
  })

  await expect(dialog).toContainText(
    'Аккаунт и все связанные с ним данные будут безвозвратно удалены',
  )
  await expect(
    dialog.getByRole('button', { name: 'Удалить навсегда' }),
  ).toBeDisabled()

  await dialog
    .getByRole('textbox', { name: 'Email для подтверждения удаления' })
    .fill(user.email)
  await dialog.getByRole('button', { name: 'Удалить навсегда' }).click()

  await expect(page.getByRole('tab', { name: 'Вход' })).toBeVisible()

  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Пароль', { exact: true }).fill(user.password)
  await page.getByRole('button', { name: 'Войти' }).click()

  await expect(page.getByRole('alert')).toContainText(
    'Неверный email или пароль.',
  )
})

test('keeps task composer field layout stable on desktop and mobile', async ({
  page,
}) => {
  const user = createE2eUser('e2e-composer-layout')
  const consoleErrors: string[] = []

  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text())
    }
  })
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message)
  })

  await registerUser({ ...user, page })

  for (const viewport of [
    { height: 1000, width: 1440 },
    { height: 844, width: 390 },
  ]) {
    await page.setViewportSize(viewport)
    await page.goto('/calendar?calendarView=day')
    await openTaskComposer(page)
    await expectComposerLayout(page)
    await page.getByRole('button', { exact: true, name: 'Закрыть' }).click()
    await expect(
      page.getByRole('dialog', { name: 'Новая задача' }),
    ).toBeHidden()
  }

  expect(consoleErrors).toEqual([])
})

test('keeps auth after reload and exposes password reset before and after failed sign-in', async ({
  page,
}) => {
  const user = createE2eUser('e2e-auth')

  await registerUser({ ...user, page })

  await page.reload()
  await expect(page.getByRole('button', { name: 'Новая задача' })).toBeVisible()

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toBe(
      'Выйти из аккаунта? Текущая сессия на этом устройстве будет завершена.',
    )
    await dialog.accept()
  })
  await page.goto('/more')
  await page.getByRole('button', { name: 'Выйти' }).click()
  await expect(page.getByRole('tab', { name: 'Вход' })).toBeVisible()

  await expect(
    page.getByRole('button', { name: 'Забыли пароль?' }),
  ).toBeVisible()

  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Пароль', { exact: true }).fill('wrong-password')
  await page.getByRole('button', { name: 'Войти' }).click()

  await expect(page.getByRole('alert')).toContainText(
    'Неверный email или пароль.',
  )

  await page.getByRole('button', { name: 'Забыли пароль?' }).click()

  await expect(
    page.getByText(`Письмо для восстановления отправлено на ${user.email}.`),
  ).toBeVisible()
})

test('recovers from an expired password reset link without editing the URL', async ({
  page,
}) => {
  const { email } = createE2eUser('e2e-expired-reset')
  await page.goto('/today?reset_token=expired-e2e-reset-token')
  await page.getByLabel('Новый пароль', { exact: true }).fill('new-password')
  await page.getByLabel('Повторите новый пароль').fill('new-password')
  await page.getByRole('button', { name: 'Сохранить пароль' }).click()
  await expect(page.getByRole('alert')).toContainText(
    'Ссылка восстановления устарела',
  )
  await page.getByRole('button', { name: 'Запросить новую ссылку' }).click()
  await expect(page).not.toHaveURL(/reset_token/)
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: 'Отправить ссылку' }).click()
  await expect(
    page.getByText(`Письмо для восстановления отправлено на ${email}.`, {
      exact: false,
    }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Ко входу' }).click()
  await expect(
    page.getByRole('button', { name: 'Войти', exact: true }),
  ).toBeVisible()
  await page.reload()
  await expect(
    page.getByRole('button', { name: 'Войти', exact: true }),
  ).toBeVisible()
})

test('creates a shared workspace and opens participant management', async ({
  page,
}) => {
  const user = createE2eUser('e2e-shared')
  const workspaceName = `E2E workspace ${user.suffix}`
  const displayName = 'Александра Константиновна Рождественская'

  await registerUser({ ...user, displayName, page })

  await page.goto('/more')
  await openWorkspaceActions(page)
  await page.getByRole('button', { name: 'Создать пространство' }).click()
  await page.getByLabel('Название').fill(workspaceName)
  await page.getByRole('button', { name: 'Создать', exact: true }).click()

  await expect(page.getByRole('heading', { name: workspaceName })).toBeVisible()
  await openWorkspaceActions(page)
  await expect(page.getByRole('button', { name: 'Участники' })).toBeVisible()

  await page.getByRole('button', { name: 'Участники' }).click()

  const participantsDialog = page.getByRole('dialog', {
    name: workspaceName,
  })

  await expect(participantsDialog).toBeVisible()
  await expect(
    participantsDialog.getByRole('heading', {
      name: 'Пригласить участника',
    }),
  ).toBeVisible()

  await page.setViewportSize({ width: 320, height: 800 })
  const participant = participantsDialog
    .getByRole('article')
    .filter({ hasText: displayName })
  const avatar = participant.locator('div[aria-hidden="true"]')
  await expect(avatar).toBeVisible()
  const box = await avatar.boundingBox()
  expect(box).not.toBeNull()
  expect(box?.width).toBe(box?.height)
})

test('creates, marks, and completes a shopping item', async ({ page }) => {
  const user = createE2eUser('e2e-shopping')
  const itemTitle = `E2E milk ${user.suffix}`

  await registerUser({ ...user, page })

  await page.goto('/shopping')
  await page.getByPlaceholder('Добавить покупку').fill(itemTitle)
  await page.getByRole('button', { name: 'Выбрать вид: Продукты' }).click()
  await page.getByRole('button', { name: 'Добавить покупку' }).click()

  const activePanel = page.getByLabel('Актуальные покупки')

  await expect(activePanel.getByText(itemTitle)).toBeVisible()

  await page
    .getByRole('button', { name: `Пометить срочным: ${itemTitle}` })
    .click()
  await expect(
    page.getByRole('button', { name: `Снять срочность: ${itemTitle}` }),
  ).toHaveAttribute('aria-pressed', 'true')

  await activePanel.getByText(itemTitle).click()

  const completedPanel = page.getByLabel('Купленные покупки')

  await expect(completedPanel.getByText(itemTitle)).toBeVisible()
})

test('redirects legacy habits route and manages a self-care item', async ({
  browser,
  page,
}) => {
  const user = createE2eUser('e2e-self-care')
  const original = `E2E water ${user.suffix}`
  const careTitle = `${original} renamed`

  await registerUser({ ...user, page })

  await page.goto(
    `/habits?habitsAction=habit&habitsActionRequest=${user.suffix}`,
  )
  await expect(page).toHaveURL(/\/self-care\?tab=rituals/)

  await page.goto(
    `/self-care?tab=rituals&selfCareAction=care&selfCareActionRequest=custom`,
  )

  const dialog = page.getByRole('dialog', { name: 'Создать свою заботу' })

  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Название').fill(original)
  await dialog.getByRole('button', { name: 'Создать заботу' }).click()

  await expect(
    page.getByRole('heading', { name: original }).last(),
  ).toBeVisible()

  await expect(
    page.getByRole('button', { name: 'Убрать из плана' }),
  ).toBeVisible()

  await page.goto('/self-care?tab=rituals')
  const reader = await browser.newPage({
    storageState: await page.context().storageState(),
  })
  const stream = reader.waitForResponse(/\/workspace-changes\?/)
  await reader.goto(page.url())
  await stream
  await expect(
    reader.getByRole('heading', { name: original }).last(),
  ).toBeVisible()
  await page
    .getByRole('button', { name: `Настроить заботу «${original}»` })
    .first()
    .click()
  const editor = page.getByRole('dialog', { name: 'Настроить заботу' })
  await editor.getByLabel('Название', { exact: true }).fill(careTitle)
  const reads: string[] = []
  reader.on('request', (request) => {
    if (
      request.method() === 'GET' &&
      request.url().includes('/api/v1/self-care')
    )
      reads.push(request.url())
  })
  await editor.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(
    reader.getByRole('heading', { name: careTitle }).last(),
  ).toBeVisible()
  expect(reads).toEqual([])
  await reader.close()
  await expect(
    page.getByRole('heading', { name: careTitle }).last(),
  ).toBeVisible()

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toBe(
      `Удалить «${careTitle}» из заботы о себе? История останется в разделе.`,
    )
    await dialog.accept()
  })
  await page
    .getByRole('button', {
      name: `Удалить заботу «${careTitle}»`,
    })
    .click()
  await expect(page.getByRole('heading', { name: careTitle })).toBeHidden()
})

test('creates self-care offline and keeps it after reconnect and reload', async ({
  context,
  page,
}) => {
  const user = createE2eUser('e2e-self-care-offline')
  const careTitle = `E2E offline care ${user.suffix}`

  await registerUser({ ...user, page })
  await page.goto(
    `/self-care?tab=rituals&selfCareAction=care&selfCareActionRequest=custom`,
  )

  const dialog = page.getByRole('dialog', { name: 'Создать свою заботу' })
  await expect(dialog.getByLabel('Название')).toBeEditable()
  await expect(
    page.getByText('Здесь пока нет забот', { exact: true }),
  ).toBeVisible()

  await context.setOffline(true)
  await expect(page.getByText('Нет подключения').first()).toBeVisible()
  await dialog.getByLabel('Название').fill(careTitle)
  await dialog.getByRole('button', { name: 'Создать заботу' }).click()

  await expect(
    page.getByRole('heading', { name: careTitle }).last(),
  ).toBeVisible()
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
    page.getByRole('heading', { name: careTitle }).last(),
  ).toBeVisible()
})

test('keeps Today and Cleaning in sync after a task is completed', async ({
  browser,
  page,
}) => {
  const user = createE2eUser('e2e-cleaning')
  const zoneTitle = `E2E zone ${user.suffix}`
  const taskTitle = `E2E wipe shelf ${user.suffix}`

  await registerUser({ ...user, page })

  await page.goto('/cleaning/settings')
  await page.getByRole('button', { name: 'Добавить зону' }).click()

  const zoneForm = page.locator('form').filter({
    has: page.getByPlaceholder('Новая зона'),
  })

  await zoneForm.getByPlaceholder('Новая зона').fill(zoneTitle)
  await zoneForm.getByRole('button', { name: 'Добавить' }).click()

  await expect(page.getByRole('heading', { name: zoneTitle })).toBeVisible()

  await page.getByRole('button', { name: 'Добавить задачу' }).last().click()
  await page.getByPlaceholder('Например: помыть холодильник').fill(taskTitle)
  await page.getByRole('button', { name: 'Создать' }).click()

  await expect(page.getByText(taskTitle)).toBeVisible()

  await page.goto('/cleaning')
  const cleaningTasks = page.locator('#cleaning-tasks')

  await expect(page.getByRole('heading', { name: zoneTitle })).toBeVisible()
  await expect(cleaningTasks.getByText(taskTitle)).toBeVisible()

  const secondDevice = await browser.newContext({
    storageState: await page.context().storageState(),
  })
  try {
    const observer = await secondDevice.newPage()
    await observer.goto(page.url())
    await expect(
      observer.locator('#cleaning-tasks').getByText(taskTitle),
    ).toBeVisible()
    const goHome = async (screen: Page) => {
      const readDay = screen.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/v1/cleaning/today' &&
          response.ok(),
      )
      await screen
        .getByRole('link', { name: 'Сегодня', exact: true })
        .first()
        .click()
      await readDay
      await expect(screen.getByText('Ресурс дня')).toBeVisible()
    }
    const cleaningCard = (screen: Page) =>
      screen.getByRole('link', { name: /Открыть уборку:/ })
    await goHome(observer)
    await expect(cleaningCard(observer)).toContainText('1 задача')

    const confirmed = page.waitForResponse(
      (response) =>
        response.url().endsWith('/complete') &&
        response.request().method() === 'POST' &&
        response.ok(),
    )
    await page
      .getByRole('button', { name: `Отметить «${taskTitle}» выполненной` })
      .click()
    await expect(
      cleaningTasks.getByText('На сегодня всё отмечено.'),
    ).toBeVisible()
    await goHome(page)
    await expect(cleaningCard(page)).toHaveCount(0)
    await confirmed
    // The second device must update while Today is still open.
    await expect(cleaningCard(observer)).toHaveCount(0)

    // Keep the old full plan on this device while the day endpoint returns the completion.
    let releasePlan!: () => void
    const slowPlan = new Promise<void>((resolve) => {
      releasePlan = resolve
    })
    await observer.route('**/api/v1/cleaning', async (route) => {
      await slowPlan
      await route.continue()
    })
    try {
      await observer.getByRole('link', { name: 'Уборка', exact: true }).click()
      await expect(
        observer
          .locator('#cleaning-tasks')
          .getByText('На сегодня всё отмечено.'),
      ).toBeVisible()
      await observer.screenshot({
        path: test.info().outputPath('cleaning-after-completion.png'),
      })
      await goHome(observer)
      await expect(cleaningCard(observer)).toHaveCount(0)
      await observer.screenshot({
        path: test.info().outputPath('today-after-cleaning.png'),
      })
    } finally {
      releasePlan()
    }
  } finally {
    await secondDevice.close()
  }
})

test('creates a cleaning zone offline and explains a conflicting rename after reconnect', async ({
  browser,
  context,
  page,
}) => {
  const user = createE2eUser('e2e-cleaning-offline')
  const zoneTitle = `E2E offline zone ${user.suffix}`

  await registerUser({ ...user, page })
  await page.goto('/cleaning/settings')
  await expect(
    page.getByRole('button', { name: 'Добавить зону' }),
  ).toBeVisible()

  await context.setOffline(true)
  await expect(
    page.getByText('Настройки открыты из сохранённых данных'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Добавить зону' }).click()

  const zoneForm = page.locator('form').filter({
    has: page.getByPlaceholder('Новая зона'),
  })
  await zoneForm.getByPlaceholder('Новая зона').fill(zoneTitle)
  await zoneForm.getByRole('button', { name: 'Добавить' }).click()

  await expect(page.getByRole('heading', { name: zoneTitle })).toBeVisible()
  await expect(
    page.getByText('Изменения сохранены на устройстве'),
  ).toBeVisible()

  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByText('Изменения сохранены на устройстве')).toBeHidden({
    timeout: 15_000,
  })

  await page.reload()
  await expect(page.getByRole('heading', { name: zoneTitle })).toBeVisible()

  const rename = async (client: Page, title: string) => {
    await client.getByRole('button', { name: 'Редактировать зону' }).click()
    const save = client.getByRole('button', { name: 'Сохранить зону' })
    await client
      .locator('form')
      .filter({ has: save })
      .getByRole('textbox')
      .first()
      .fill(title)
    await save.click()
    await expect(client.getByRole('heading', { name: title })).toBeVisible()
  }
  const other = await browser.newPage({
    storageState: await context.storageState(),
  })
  try {
    await other.goto(page.url())
    await expect(other.getByRole('heading', { name: zoneTitle })).toBeVisible()
    await context.setOffline(true)
    await rename(page, 'Кухня А')
    const saved = other.waitForResponse(
      (r) =>
        r.request().method() === 'PATCH' &&
        r.url().includes('/cleaning/zones/') &&
        r.ok(),
    )
    await rename(other, 'Кухня Б')
    await saved
    await context.setOffline(false)
    await page.getByRole('button', { name: 'Обновить и повторить' }).click()
    await expect(
      page.getByText(/Не удалось объединить изменения/),
    ).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Кухня Б' })).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Отменить локальные изменения' }),
    ).toBeVisible()
  } finally {
    await other.close()
  }
})
