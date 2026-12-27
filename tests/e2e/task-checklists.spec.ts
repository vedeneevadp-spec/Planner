import AxeBuilder from '@axe-core/playwright'
import {
  getCurrentInstantMs,
  getTodayDate,
  taskNextStageResponseSchema,
  taskRecordSchema,
} from '@planner/contracts'
import { expect, type Page, test } from '@playwright/test'

test.use({
  extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.16' },
  timezoneId: 'UTC',
})

test('список в задаче, копирование группы и ручное завершение с пропусками', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const form = await openComposer(page)
  await form.getByRole('textbox', { name: 'Задача' }).fill('Внести показания')
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  await form.getByLabel('Пункт 1', { exact: true }).press('Enter')
  await form.getByLabel('Пункт 2', { exact: true }).fill('Свет')
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 1').fill('Дом 1')
  await form.getByRole('button', { name: 'Дублировать группу Дом 1' }).click()
  await expect(form.getByLabel('Название группы 2')).toHaveValue('Дом 2')
  await expect(form.getByLabel('Дом 2, пункт 1', { exact: true })).toHaveValue(
    'Газ',
  )
  await expect(form.getByLabel('Дом 2, пункт 2', { exact: true })).toHaveValue(
    'Свет',
  )
  await form.getByLabel('Дом 2, пункт 2', { exact: true }).fill('Электричество')
  await expect(form.getByLabel('Дом 1, пункт 2', { exact: true })).toHaveValue(
    'Свет',
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await form
    .getByLabel('Дом 2, пункт 2', { exact: true })
    .scrollIntoViewIfNeeded()
  const group1 = await form.getByLabel('Название группы 1').boundingBox()
  const group2 = await form.getByLabel('Название группы 2').boundingBox()
  expect(group2?.y).toBeGreaterThan(group1?.y ?? 0)
  await expect(
    form.getByRole('heading', { name: 'Список 4 пункта' }),
  ).toBeVisible()
  await expect(
    form
      .getByRole('heading', { name: 'Список 4 пункта' })
      .getByText('4', { exact: true }),
  ).toBeVisible()
  await expect(
    form.getByRole('button', { name: 'Создать задачу' }).first(),
  ).toBeInViewport()
  await page.setViewportSize({ width: 1280, height: 850 })
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await form.getByRole('button', { name: 'Создать задачу' }).click()
  expect((await created).status()).toBe(201)
  const open = page.getByRole('button', {
    name: 'Открыть карточку задачи Внести показания',
  })
  await open.first().click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  const done = card.getByRole('button', { name: 'Завершить задачу' })
  const gas = card.getByRole('checkbox', { name: 'Дом 1 — Газ' })
  const power = card.getByRole('checkbox', { name: 'Дом 2 — Электричество' })
  const changed = () =>
    page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/checklist'),
    )
  const first = changed()
  await gas.click()
  await expect(gas).toBeChecked()
  expect((await first).status()).toBe(200)
  const second = changed()
  await power.click()
  await expect(power).toBeChecked()
  expect((await second).status()).toBe(200)
  await expect(card.getByText('2 из 4')).toBeVisible()
  await page.reload()
  await page
    .getByRole('button', { name: 'Завершить задачу', exact: true })
    .first()
    .click()
  const confirm = page.getByRole('dialog', {
    name: 'Остались неотмеченные пункты',
  })
  await expect(confirm.getByRole('listitem')).toHaveText([
    'Дом 1 — Свет',
    'Дом 2 — Газ',
  ])
  for (const width of [320, 360, 375, 390, 412, 430, 768, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 })
    await expect(
      confirm.getByRole('button', { name: 'Вернуться к списку' }),
    ).toBeInViewport({ ratio: 1 })
    await expect(
      confirm.getByRole('button', { name: 'Всё равно завершить' }),
    ).toBeInViewport({ ratio: 1 })
    expect(
      await confirm.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true)
    if (width === 320 || width === 390) {
      await page.screenshot({
        path: test.info().outputPath('confirm-' + width + '.png'),
      })
    }
  }
  await confirm.getByRole('button', { name: 'Вернуться к списку' }).click()
  await expect(gas).toBeChecked()
  await expect(power).toBeChecked()
  await expect(
    card.getByRole('checkbox', { name: 'Дом 1 — Свет' }),
  ).toBeFocused()
  await expect(card.getByText('2 из 4')).toBeVisible()
  await done.click()
  const completed = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/status'),
  )
  await confirm.getByRole('button', { name: 'Всё равно завершить' }).click()
  const result = await completed
  expect(result.status()).toBe(200)
  expect(await result.json()).toMatchObject({
    status: 'done',
    checklist: [
      { items: [{ checked: true }, { checked: false }] },
      { items: [{ checked: false }, { checked: true }] },
    ],
  })
  expect(errors).toEqual([])
})

async function openComposer(
  page: Page,
  viewport?: { width: number; height: number },
  email = `checklist-${getCurrentInstantMs()}@example.test`,
) {
  await page.goto('/today')
  await page.getByRole('tab', { name: 'Регистрация' }).click()
  await page.getByLabel('Имя').fill('Проверка списков')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill('e2e-password')
  await page.getByLabel('Подтвердите пароль').fill('e2e-password')
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()
  const create = page.getByRole('button', { name: 'Новая задача', exact: true })
  await expect(create).toBeVisible()
  if (viewport) await page.setViewportSize(viewport)
  await create.click()
  const form = page.getByRole('dialog', { name: 'Новая задача' })
  await form.getByRole('button', { name: 'Указать дату' }).click()
  await form.getByLabel('План').fill(getTodayDate('UTC'))

  return form
}

test('уведомление об отключении сети сохраняет открытое меню и фокус', async ({
  page,
  context,
}) => {
  const form = await openComposer(page)
  const title = 'Проверить показания'
  await form.getByLabel('Задача', { exact: true }).fill(title)
  await form
    .getByRole('button', { name: /^(Создать|Добавить) задачу$/ })
    .click()
  const trigger = page.getByRole('button', {
    name: 'Действия с задачей ' + title,
  })
  await expect(trigger).toBeVisible()
  // Place the trigger just above the bottom edge with or without a seasonal banner.
  const bottom = await trigger.evaluate(
    (el) => el.getBoundingClientRect().bottom,
  )
  await page.setViewportSize({ width: 1280, height: Math.ceil(bottom) + 12 })
  await trigger.click()
  const edit = page.getByRole('menuitem', { name: 'Редактировать' })
  await edit.focus()
  await context.setOffline(true)
  await expect(page.getByText(/Нет подключения · показываем/)).toBeVisible()
  await expect(trigger).toBeInViewport()
  await expect(edit).toBeFocused()
  await expect(edit).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(edit).toHaveCount(0)
})

test('меню закрывается, когда кнопка задачи уходит за границу списка', async ({
  page,
}) => {
  const form = await openComposer(page)
  for (let i = 1; i <= 12; i++) {
    if (i > 1) {
      await page
        .getByRole('button', { name: 'Новая задача', exact: true })
        .click()
      await form.getByRole('button', { name: 'Сегодня', exact: true }).click()
    }
    await form.getByLabel('Задача', { exact: true }).fill('Дом ' + i)
    await form
      .getByRole('button', { name: /^(Создать|Добавить) задачу$/ })
      .click()
    await expect(form).toBeHidden()
  }
  await page.setViewportSize({ width: 390, height: 650 })
  const buttons = page.getByRole('button', { name: /Действия с задачей Дом / })
  await expect(buttons).toHaveCount(12)
  const menu = page.getByRole('menu')
  for (const [trigger, delta] of [
    [buttons.last(), -2100],
    [buttons.first(), 2100],
  ] as const) {
    await trigger.click()
    await expect(menu).toBeVisible()
    await page.mouse.move(41, 303)
    await page.mouse.wheel(0, delta)
    await expect(trigger).not.toBeInViewport()
    await expect(menu).toHaveCount(0)
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  }
})

test('обычный список можно менять, отметить без сети и завершить вручную', async ({
  page,
  context,
}) => {
  const form = await openComposer(page)
  await form.getByRole('textbox', { name: 'Задача' }).fill('Проверить квартиру')
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Окна')
  await form
    .getByRole('button', { name: 'Добавить пункт', exact: true })
    .click()
  await form.getByLabel('Пункт 2', { exact: true }).fill('Дверь')
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await form.getByRole('button', { name: 'Создать задачу' }).click()
  expect((await created).status()).toBe(201)
  const open = page
    .getByRole('button', { name: 'Открыть карточку задачи Проверить квартиру' })
    .first()
  await open.click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  const marked = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/checklist'),
  )
  await card.getByRole('checkbox', { name: 'Окна' }).click()
  expect((await marked).status()).toBe(200)
  const actions = card.getByRole('button', {
    name: 'Действия с задачей Проверить квартиру',
  })
  await actions.click()
  await page.keyboard.press('Tab')
  await expect(card.getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(card.getByRole('menu')).toHaveCount(0)
  await expect(actions).toBeFocused()
  const edit = card.getByRole('menuitem', { name: 'Редактировать' })
  const editor = page.getByRole('dialog', { name: 'Редактировать задачу' })
  await actions.click()
  await edit.click()
  await expect(editor).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(editor).toBeHidden()
  await expect(actions).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(card).toBeHidden()
  await expect(open).toBeFocused()
  await open.click()
  await actions.click()
  await edit.click()
  await expect(
    editor.getByRole('img', { name: 'Пункт 1 — выполнено' }),
  ).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('progress-edit.png') })
  await editor.getByRole('button', { name: 'Переместить. Пункт 1' }).click()
  await editor.getByRole('button', { name: '↓ Ниже' }).click()
  await expect(editor.getByLabel('Пункт 2', { exact: true })).toHaveValue(
    'Окна',
  )
  await editor.getByLabel('Пункт 2', { exact: true }).fill('Все окна')
  const edited = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && /\/tasks\/[^/]+$/u.test(r.url()),
  )
  await editor.getByRole('button', { name: 'Сохранить', exact: true }).click()
  expect((await edited).status()).toBe(200)
  await expect(card.getByRole('checkbox', { name: 'Все окна' })).toBeChecked()
  await context.setOffline(true)
  const door = card.getByRole('checkbox', { name: 'Дверь' })
  await door.click()
  await expect(card.getByText('2 из 2')).toBeVisible()
  await expect(
    card.getByRole('button', { name: 'Завершить задачу' }),
  ).toHaveAttribute('title', /Все пункты отмечены/)
  await expect(
    card.getByRole('button', { name: 'Завершить задачу' }),
  ).toBeEnabled()
  await page.screenshot({ path: test.info().outputPath('progress-full.png') })
  const synced = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/checklist'),
  )
  await context.setOffline(false)
  expect((await synced).status()).toBe(200)
  await page.reload()
  await open.click()
  await expect(door).toBeChecked()
  const completed = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/status'),
  )
  await card.getByRole('button', { name: 'Завершить задачу' }).click()
  expect((await completed).status()).toBe(200)
  await expect(
    page.getByRole('dialog', { name: 'Остались неотмеченные пункты' }),
  ).toHaveCount(0)
})

test('узкий экран: доступные действия, защита от удаления и пустых групп', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.route('**/api/v1/icon-assets/**', (route) => route.abort())
  const form = await openComposer(page, { width: 360, height: 740 })
  await form.getByRole('textbox', { name: 'Задача' }).fill('Показания')
  const add = form.getByRole('button', { name: 'Добавить список' })
  await expect(add).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: test.info().outputPath('entry-360.png') })
  await add.click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 1').fill('Дом 1')
  const important = form.getByRole('button', { name: 'Пометить как важное' })
  await expect(important.getByText('!', { exact: true })).toBeVisible()
  await important.focus()
  for (const name of ['Сегодня', 'Завтра', 'Указать дату']) {
    await page.keyboard.press('Tab')
    await expect(form.getByRole('button', { name, exact: true })).toBeFocused()
  }
  const copy = form.getByRole('button', { name: 'Дублировать группу Дом 1' })
  const rect = await copy.boundingBox()
  expect(rect?.width).toBeGreaterThanOrEqual(44)
  expect(rect?.height).toBeGreaterThanOrEqual(44)
  await form.getByRole('button', { name: 'Действия с группой Дом 1' }).click()
  await form.getByRole('button', { name: 'Копировать группу' }).click()
  await expect(form.getByLabel('Дом 2, пункт 1', { exact: true })).toHaveValue(
    'Газ',
  )
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 3').fill('Дача')
  await form.getByRole('button', { name: 'Свернуть Дача' }).click()
  const submit = form.getByRole('button', { name: 'Создать задачу' }).first()
  await expect(submit).toBeInViewport()
  await submit.click()
  const field = form.getByLabel('Дача, пункт 1', { exact: true })
  await expect(field).toBeFocused()
  await expect(field).toHaveAccessibleDescription(/добавьте хотя бы один пункт/)
  await field.fill('Вода')
  await expect(form.getByText(/добавьте хотя бы один пункт/)).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 568 })
  const remove = form.getByRole('button', { name: 'Убрать список' })
  const groupAction = form.getByRole('button', { name: 'Добавить группу' })
  await expect(groupAction).toBeVisible()
  const addBox = await groupAction.boundingBox()
  const removeBox = await remove.boundingBox()
  expect(removeBox?.y).toBe(addBox?.y)
  await remove.click()
  const prompt = page.getByRole('dialog', { name: 'Убрать список?' })
  await expect(prompt).toContainText('3 пункта')
  await expect(prompt.getByRole('button', { name: 'Отмена' })).toBeFocused()
  await page.screenshot({ path: test.info().outputPath('remove-320.png') })
  await page.keyboard.press('Escape')
  await expect(prompt).toHaveCount(0)
  await expect(field).toHaveValue('Вода')
  await form.getByRole('button', { name: 'Удалить. Дом 1, пункт 1' }).click()
  const undo = form.getByRole('button', { name: 'Вернуть', exact: true })
  await expect(undo).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: test.info().outputPath('undo-320.png') })
  await undo.click()
  await expect(form.getByLabel('Дом 1, пункт 1', { exact: true })).toHaveValue(
    'Газ',
  )
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 844 })
    await form.getByRole('textbox', { name: 'Задача' }).scrollIntoViewIfNeeded()
    expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    )
    await page.screenshot({
      path: test.info().outputPath('editor-' + width + '.png'),
    })
  }
})

test('длинные подписи не дробят счётчик и оставляют галочку у первой строки', async ({
  page,
}) => {
  const form = await openComposer(page, { width: 320, height: 568 })
  const group =
    'Загородный дом на улице Академика Королёва, корпус 2, квартира 56'
  const title =
    'Электроэнергия по дневному тарифу, показания основного и резервного счётчиков'
  await form.getByRole('textbox', { name: 'Задача' }).fill('Счётчики')
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill(title)
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 1').fill(group)
  await form.getByRole('button', { name: 'Создать задачу' }).first().click()
  await page
    .getByRole('button', { name: 'Открыть карточку задачи Счётчики' })
    .first()
    .click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  const count = card.getByText('0/1', { exact: true })
  await expect(count).toBeVisible()
  expect(
    await count.evaluate((el) => {
      const text = document.createRange()
      text.selectNodeContents(el)
      return new Set(Array.from(text.getClientRects(), (rect) => rect.top)).size
    }),
  ).toBe(1)
  const box = await card.getByRole('checkbox').boundingBox()
  const label = await card.getByText(title, { exact: true }).boundingBox()
  expect(box && label && Math.abs(box.y - label.y)).toBeLessThan(6)
  await page.screenshot({ path: test.info().outputPath('long-card-320.png') })
  await card.getByRole('button', { name: 'Завершить задачу' }).click()
  const prompt = page.getByRole('dialog', {
    name: 'Остались неотмеченные пункты',
  })
  await expect(
    prompt.getByRole('button', { name: 'Всё равно завершить' }),
  ).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(card.getByRole('checkbox')).toBeFocused()
})

test('возврат к пропуску из следующего этапа сохраняет черновик с датой', async ({
  page,
}) => {
  const form = await openComposer(page)
  await form.getByRole('textbox', { name: 'Задача' }).fill('Передать показания')
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Свет')
  await form.getByRole('button', { name: 'Создать задачу' }).click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  const stage = page.getByRole('dialog', { name: 'Завершить и создать этап' })
  const draftTitle = 'Проверить квитанции'
  const item = card.getByRole('checkbox', { name: 'Свет' })
  const confirm = page.getByRole('dialog', {
    name: 'Остались неотмеченные пункты',
  })
  for (const from of [page, card]) {
    await from
      .getByRole('button', { name: 'Действия с задачей Передать показания' })
      .click()
    await from
      .getByRole('menuitem', { name: 'Завершить и создать следующий этап' })
      .click()
    await stage.getByLabel('Название').fill(draftTitle)
    await stage.getByRole('button', { name: 'Завтра' }).click()
    const date = await stage.getByLabel('Дата', { exact: true }).inputValue()
    await stage.getByRole('button', { name: 'Создать', exact: true }).click()
    await confirm.getByRole('button', { name: 'Вернуться к списку' }).click()
    await expect(stage).toHaveCount(0)
    await expect(item).toBeFocused()
    await card
      .getByRole('button', { name: /Продолжить создание этапа/ })
      .click()
    await expect(stage.getByLabel('Название')).toHaveValue(draftTitle)
    await expect(stage.getByLabel('Дата', { exact: true })).toHaveValue(date)
    await stage.getByRole('button', { name: 'Отмена' }).click()
    await expect(
      card.getByRole('button', { name: /Продолжить создание этапа/ }),
    ).toHaveCount(0)
  }
})

test('после потери ответа о правке списка применяет отметку и завершение ровно один раз', async ({
  page,
  context,
}) => {
  const form = await openComposer(page)
  const title = 'Внести показания за месяц'
  await form.getByRole('textbox', { name: 'Задача' }).fill(title)
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  await form.getByLabel('Пункт 1', { exact: true }).press('Enter')
  await form.getByLabel('Пункт 2', { exact: true }).fill('Свет')
  await form.getByRole('button', { name: 'Без повтора' }).click()
  await form.getByLabel('Повторять задачу').check()
  await form.getByRole('button', { name: /^Тип повтора/ }).click()
  await form.getByRole('option', { name: 'Месяцы' }).click()
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(
    form.getByRole('button', { name: 'Тип повтора Месяцы' }),
  ).toBeVisible()
  const scan = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .withRules(['label-content-name-mismatch'])
    .analyze()
  expect(scan.violations).toEqual([])
  await page.setViewportSize({ width: 1280, height: 850 })
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await form.getByRole('button', { name: 'Создать задачу' }).click()
  const { id } = taskRecordSchema.parse(await (await created).json())
  await page
    .getByRole('button', { name: 'Открыть карточку задачи ' + title })
    .first()
    .click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  await card
    .getByRole('button', { name: 'Действия с задачей ' + title })
    .click()
  await page.getByRole('menuitem', { name: 'Редактировать' }).click()
  const edit = page.getByRole('dialog', { name: 'Редактировать задачу' })
  await edit.getByLabel('Пункт 1', { exact: true }).fill('Газ в квартире')
  const path = '/api/v1/tasks/' + id
  const lost = page.waitForEvent(
    'requestfailed',
    (r) => r.method() === 'PATCH' && r.url().endsWith(path),
  )
  let accepted = 0
  await page.route('**' + path, async (route) => {
    if (route.request().method() !== 'PATCH' || accepted)
      return route.continue()
    const response = await route.fetch()
    accepted = response.status()
    await context.setOffline(true)
    await route.abort('failed')
  })
  await edit.getByRole('button', { name: 'Сохранить' }).click()
  await lost
  expect(accepted).toBe(200)
  await card.getByRole('checkbox', { name: 'Свет' }).check()
  await card.getByRole('button', { name: 'Завершить задачу' }).click()
  const confirm = page.getByRole('dialog', {
    name: 'Остались неотмеченные пункты',
  })
  await expect(confirm).toContainText('Газ в квартире')
  await confirm.getByRole('button', { name: 'Всё равно завершить' }).click()
  const completed = page.waitForResponse((r) =>
    r.url().endsWith(path + '/status'),
  )
  await context.setOffline(false)
  const result = await completed
  expect(result.status()).toBe(200)
  expect(await result.json()).toMatchObject({
    version: 4,
    status: 'done',
    checklist: [
      {
        items: [
          { title: 'Газ в квартире', checked: false },
          { title: 'Свет', checked: true },
        ],
      },
    ],
  })
  await expect(page.getByText(/Несинхронизированные изменения/)).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/calendar?calendarView=schedule')
  const period = page.getByTestId('calendar-period-title')
  await expect(period).toBeVisible()
  expect(
    await period.evaluate((el) => {
      // Measure the date text itself. A rotating loader shares the container.
      const box = el.parentElement?.getBoundingClientRect()
      const lines = [...el.getClientRects()]
      return (
        box &&
        lines.length > 0 &&
        lines.every((line) => line.left >= box.left && line.right <= box.right)
      )
    }),
  ).toBe(true)
})

test('потеря ответа о переносе не останавливает последующие отметки и завершение', async ({
  page,
  context,
}) => {
  const form = await openComposer(page, { width: 390, height: 844 })
  const title = 'Отправить показания завтра'
  await form.getByRole('textbox', { name: 'Задача' }).fill(title)
  await form.getByRole('button', { name: 'Завтра', exact: true }).click()
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await form.getByRole('button', { name: 'Создать задачу' }).first().click()
  const { id } = taskRecordSchema.parse(await (await created).json())
  await page.goto('/calendar?calendarView=schedule')
  const entry = page.locator('button[title="' + title + '"]:enabled').first()
  await entry.click()
  const card = page.getByRole('dialog', { name: 'Карточка задачи' })
  const path = '/api/v1/tasks/' + id + '/schedule'
  const lost = page.waitForEvent('requestfailed', (r) => r.url().endsWith(path))
  let accepted = 0
  await page.route('**' + path, async (route) => {
    if (route.request().method() !== 'PATCH' || accepted)
      return route.continue()
    accepted = (await route.fetch()).status()
    await context.setOffline(true)
    await route.abort('failed')
  })
  await card
    .getByRole('button', { name: 'Действия с задачей ' + title })
    .click()
  await page.getByRole('menuitem', { name: 'На сегодня', exact: true }).click()
  await lost
  expect(accepted).toBe(200)
  if (!(await card.isVisible())) await entry.click()
  await card.getByRole('checkbox', { name: 'Газ' }).check()
  await expect(card.getByText('1 из 1')).toBeVisible()
  await card.getByRole('button', { name: 'Завершить задачу' }).click()
  const replay = page.waitForResponse((r) => r.url().endsWith(path))
  const done = page.waitForResponse((r) =>
    r.url().endsWith('/' + id + '/status'),
  )
  await context.setOffline(false)
  expect((await replay).status()).toBe(200)
  expect(taskRecordSchema.parse(await (await done).json())).toMatchObject({
    plannedDate: getTodayDate('UTC'),
    status: 'done',
    version: 4,
    checklist: [{ items: [{ title: 'Газ', checked: true }] }],
  })
  await expect(page.getByText(/Несинхронизированные изменения/)).toHaveCount(0)
})

test('показывает ошибку возле повреждённого названия и отправляет исправленную задачу', async ({
  page,
  context,
}) => {
  const form = await openComposer(page, { width: 320, height: 568 })
  const title = 'Проверить показания'
  await form.getByRole('textbox', { name: 'Задача' }).fill(title)
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 1').fill('Дом 1')
  await context.setOffline(true)
  await form.getByRole('button', { name: 'Создать задачу' }).first().click()
  await expect(form).toBeHidden()

  // Old versions could leave half of an emoji in the durable queue.
  await page.evaluate(
    (title) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('planner-offline')
        request.onerror = () => reject(new Error('Не удалось открыть очередь'))
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction('mutationQueue', 'readwrite')
          db.close()
          tx.oncomplete = () => resolve()
          tx.onabort = () =>
            reject(new Error('Не удалось подготовить запись старой версии'))
          const store = tx.objectStore('mutationQueue')
          const rows = store.getAll()
          rows.onsuccess = () => {
            const isRecord = (
              value: unknown,
            ): value is Record<string, unknown> =>
              typeof value === 'object' &&
              value !== null &&
              !Array.isArray(value)
            const op: unknown = rows.result[0]
            if (
              rows.result.length !== 1 ||
              !isRecord(op) ||
              op.type !== 'task.create' ||
              !isRecord(op.input) ||
              op.input.title !== title ||
              !Array.isArray(op.input.checklist)
            )
              return tx.abort()
            const group: unknown = op.input.checklist[0]
            if (!isRecord(group) || group.title !== 'Дом 1') return tx.abort()
            group.title = 'Дом\ud83c 1'
            store.put(op)
          }
        }
      }),
    title,
  )
  await context.setOffline(false)
  const panel = page.getByRole('complementary', {
    name: 'Несинхронизированные изменения',
  })
  await panel.getByText(/Несинхронизированные изменения \(/).click()
  const edit = panel.getByLabel('Название группы 1')
  const submit = panel.getByRole('button', { name: 'Сохранить и отправить' })
  await expect(edit).toHaveValue('Дом 1')
  await edit.fill('')
  await expect(submit).toBeDisabled()
  await expect(panel.getByRole('alert')).toBeInViewport({ ratio: 1 })
  await expect(edit).toBeInViewport({ ratio: 1 })
  await expect(edit).toBeFocused()
  await edit.fill('Дом 🏡 1')
  await edit.press('Tab')
  await expect(submit).toBeFocused()
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await submit.click()
  expect(taskRecordSchema.parse(await (await created).json())).toMatchObject({
    title,
    checklist: [{ title: 'Дом 🏡 1', items: [{ title: 'Газ' }] }],
  })
  await expect(panel).toHaveCount(0)
})

async function openReadingsOnTwoDevices(
  page: Page,
  other: Page,
  monthly = false,
) {
  const email = `conflict-${getCurrentInstantMs()}@example.test`
  const form = await openComposer(page, { width: 390, height: 844 }, email)
  const title = 'Показания дома'
  await form.getByRole('textbox', { name: 'Задача' }).fill(title)
  await form.getByRole('button', { name: 'Добавить список' }).click()
  await form.getByLabel('Пункт 1', { exact: true }).fill('Газ')
  await form.getByLabel('Пункт 1', { exact: true }).press('Enter')
  await form.getByLabel('Пункт 2', { exact: true }).fill('Свет')
  await form.getByRole('button', { name: 'Добавить группу' }).click()
  await form.getByLabel('Название группы 1').fill('Дом 1')
  await form.getByRole('button', { name: 'Дублировать группу Дом 1' }).click()
  if (monthly) {
    await form.getByRole('button', { name: 'Без повтора' }).click()
    await form.getByLabel('Повторять задачу').check()
    await form.getByRole('button', { name: /^Тип повтора/ }).click()
    await page.getByRole('option', { name: 'Месяцы' }).click()
  }
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/tasks'),
  )
  await form.getByRole('button', { name: 'Создать задачу' }).first().click()
  expect((await created).status()).toBe(201)
  const open = async (p: Page) => {
    await p
      .getByRole('button', { name: 'Открыть карточку задачи ' + title })
      .first()
      .click()
    return p.getByRole('dialog', { name: 'Карточка задачи' })
  }
  const card = await open(page)
  // The second device has its own test client address across all scenarios.
  await other.setExtraHTTPHeaders({ 'x-forwarded-for': '192.0.2.20' })
  await other.goto('/today')
  await other.getByLabel('Email').fill(email)
  await other.getByLabel('Пароль', { exact: true }).fill('e2e-password')
  const login = other.waitForResponse((r) =>
    r.url().endsWith('/api/v1/auth/sign-in'),
  )
  await other.getByRole('button', { name: 'Войти' }).click()
  expect((await login).status()).toBe(200)
  const second = await open(other)
  return { title, card, second, open }
}

for (const detach of [false, true]) {
  test(
    detach
      ? 'после отвязки и удаления этапа возврат задачи ждёт подтверждения замены'
      : 'удалённый после обрыва этап заменяется только по подтверждению, без возврата месячной задачи',
    async ({ page, context, browser }) => {
      const other = await browser.newPage({ timezoneId: 'UTC' })
      try {
        const { title, card } = await openReadingsOnTwoDevices(
          page,
          other,
          true,
        )
        const stageTitle = 'Оплатить свет'
        const saved: string[] = []
        await page.route('**/api/v1/tasks/*/next-stage', async (route) => {
          if (route.request().method() !== 'POST') return route.continue()
          const response = await route.fetch()
          if (!response.ok()) return route.fulfill({ response })
          const { nextTask } = taskNextStageResponseSchema.parse(
            await response.json(),
          )
          if (!saved.length) {
            await context.setOffline(true)
            await route.abort('failed')
            saved.push(nextTask.id)
            return
          }
          saved.push(nextTask.id)
          return route.fulfill({ response })
        })
        await context.setOffline(true)
        await card
          .getByRole('button', { name: 'Действия с задачей ' + title })
          .click()
        await page
          .getByRole('menuitem', { name: 'Завершить и создать следующий этап' })
          .click()
        const dialog = page.getByRole('dialog', {
          name: 'Завершить и создать этап',
        })
        await dialog.getByRole('textbox').first().fill(stageTitle)
        await dialog
          .getByRole('button', { name: 'Сегодня', exact: true })
          .click()
        await dialog
          .getByRole('button', { name: 'Создать', exact: true })
          .click()
        await page.getByRole('button', { name: 'Всё равно завершить' }).click()
        await expect(
          page.getByRole('button', {
            name: 'Открыть карточку задачи ' + stageTitle,
          }),
        ).toBeVisible()
        await context.setOffline(false)
        await expect.poll(() => saved.length).toBe(1)
        if (detach) {
          // Второй клиент использует API отвязки. Удаление выполняется через меню.
          const read = other.waitForRequest(
            (request) =>
              request.method() === 'GET' &&
              request.url().includes('/api/v1/tasks'),
          )
          await other.reload()
          const request = await read
          const headers = request.headers()
          const response = await other.request.post(
            new URL(
              '/api/v1/tasks/' + saved[0] + '/chain/detach',
              request.url(),
            ).href,
            {
              headers: Object.fromEntries(
                Object.entries(headers).filter(([name]) =>
                  [
                    'authorization',
                    'x-workspace-id',
                    'x-actor-user-id',
                    'x-workspace-write-epoch',
                    'x-forwarded-for',
                  ].includes(name),
                ),
              ),
              data: { expectedVersion: 1 },
            },
          )
          expect(response.status()).toBe(200)
        }
        await other.reload()
        await other
          .getByRole('button', { name: 'Действия с задачей ' + stageTitle })
          .click()
        const deletion = other.waitForResponse(
          (r) =>
            r.request().method() === 'DELETE' && r.url().includes(saved[0]!),
        )
        await other
          .getByRole('menuitem', { name: 'Удалить', exact: true })
          .click()
        expect((await deletion).status()).toBe(204)
        await context.setOffline(false)
        const panel = page.getByRole('complementary', {
          name: 'Несинхронизированные изменения',
        })
        await expect(panel).toBeVisible()
        await page.reload()
        await panel.getByText(/Несинхронизированные изменения \(/).click()
        const replace = panel.getByRole('checkbox', {
          name: 'Создать новый этап взамен удалённого',
        })
        const create = panel.getByRole('button', {
          name: 'Создать этап без возврата',
        })
        await expect(create).toBeDisabled()
        const reopen = panel.getByRole('button', {
          name: /Вернуть, применить выбранное/,
        })
        await expect(reopen).toBeDisabled()
        await replace.focus()
        await page.keyboard.press('Space')
        const accepted = page.waitForResponse(
          (r) =>
            r.url().endsWith('/next-stage') && r.request().method() === 'POST',
        )
        await (detach ? reopen : create).click()
        const result = taskNextStageResponseSchema.parse(
          await (await accepted).json(),
        )
        expect(result.currentTask.status).toBe(detach ? 'todo' : 'done')
        expect(result.nextTask.title).toBe(stageTitle)
        expect(saved).toHaveLength(2)
        expect(saved[1]).not.toBe(saved[0])
        await expect(panel).toBeHidden()
      } finally {
        await other.close()
      }
    },
  )
}

test('удалённый на другом устройстве пункт не мешает сохранить остальные офлайн-отметки', async ({
  page,
  context,
  browser,
}) => {
  const other = await browser.newPage({ timezoneId: 'UTC' })
  try {
    const { title, card, second, open } = await openReadingsOnTwoDevices(
      page,
      other,
      true,
    )
    await context.setOffline(true)
    await card.getByRole('checkbox', { name: 'Дом 1 — Газ' }).check()
    await card.getByRole('checkbox', { name: 'Дом 2 — Газ' }).check()
    await card.getByRole('button', { name: 'Закрыть', exact: true }).click()
    await other.setViewportSize({ width: 390, height: 844 })
    await second
      .getByRole('button', { name: 'Действия с задачей ' + title })
      .click()
    await other
      .getByRole('menuitem', { name: 'Редактировать', exact: true })
      .click()
    const editor = other.getByRole('dialog', { name: 'Редактировать задачу' })
    await editor
      .getByRole('button', { name: 'Удалить. Дом 1, пункт 1' })
      .click()
    // Редактор закрывается до ответа API. Первое устройство должно
    // вернуться в сеть только после сохранения удаления на втором.
    const removal = other.waitForResponse(
      (r) =>
        r.request().method() === 'PATCH' && /\/tasks\/[^/]+$/u.test(r.url()),
    )
    await editor.getByLabel('Сохранить', { exact: true }).click()
    expect((await removal).status()).toBe(200)
    await expect(editor).toBeHidden()
    await expect(
      second.getByRole('checkbox', { name: 'Дом 1 — Газ' }),
    ).toHaveCount(0)
    const panel = page.getByRole('complementary', {
      name: 'Несинхронизированные изменения',
    })
    await context.setOffline(false)
    await expect(panel).toContainText('Несинхронизированные изменения (2)')
    await page.reload()
    await page.setViewportSize({ width: 320, height: 568 })
    await panel.getByText(/Несинхронизированные изменения \(/).click()
    const save = panel.getByRole('button', { name: 'Применить выбранное' })
    await expect(save).toBeDisabled()
    const accept = panel.getByRole('checkbox', {
      name: /Пропустить.*Дом 1 — Газ/,
    })
    await accept.focus()
    await page.keyboard.press('Space')
    await expect(save).toBeEnabled()
    await accept.uncheck()
    await expect(save).toBeDisabled()
    await accept.check()
    await page.screenshot({ path: test.info().outputPath('deleted-item.png') })
    await save.click()
    await expect(panel).toHaveCount(0)
    await page.reload()
    const updated = await open(page)
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 1 — Газ' }),
    ).toHaveCount(0)
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 2 — Газ' }),
    ).toBeChecked()
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 1 — Свет' }),
    ).not.toBeChecked()
  } finally {
    await other.close()
  }
})

test('сверяет список, если сначала изменили пункт без сети, а затем отметили другой', async ({
  page,
  context,
  browser,
}) => {
  const other = await browser.newPage({ timezoneId: 'UTC' })
  try {
    const { title, card, second, open } = await openReadingsOnTwoDevices(
      page,
      other,
      true,
    )
    await context.setOffline(true)
    await card
      .getByRole('button', { name: 'Действия с задачей ' + title })
      .click()
    await page
      .getByRole('menuitem', { name: 'Редактировать', exact: true })
      .click()
    const editor = page.getByRole('dialog', { name: 'Редактировать задачу' })
    await editor
      .getByLabel('Дом 1, пункт 2', { exact: true })
      .fill('Электричество')
    await editor.getByLabel('Сохранить', { exact: true }).click()
    await expect(editor).toBeHidden()
    await card.getByRole('checkbox', { name: 'Дом 1 — Газ' }).check()
    await card.getByRole('button', { name: 'Закрыть', exact: true }).click()
    const saved = other.waitForResponse((r) => r.url().endsWith('/checklist'))
    await second.getByRole('checkbox', { name: 'Дом 2 — Свет' }).check()
    expect((await saved).status()).toBe(200)
    const panel = page.getByRole('complementary', {
      name: 'Несинхронизированные изменения',
    })
    await context.setOffline(false)
    await expect(panel).toContainText('Несинхронизированные изменения (2)')
    await page.reload()
    await page.setViewportSize({ width: 320, height: 568 })
    await panel.getByText(/Несинхронизированные изменения \(/).click()
    await expect(
      panel.getByRole('group', { name: 'Состав списка', exact: true }),
    ).toBeVisible()
    const proposed = panel.getByRole('radio', {
      name: /Предлагаемый список.*Электричество/,
    })
    await proposed.focus()
    await page.keyboard.press('Space')
    await expect(proposed).toBeChecked()
    await panel.getByRole('button', { name: 'Применить выбранное' }).click()
    await expect(panel).toHaveCount(0)
    await page.reload()
    const updated = await open(page)
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 1 — Электричество' }),
    ).not.toBeChecked()
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 1 — Газ' }),
    ).toBeChecked()
    await expect(
      updated.getByRole('checkbox', { name: 'Дом 2 — Свет' }),
    ).toBeChecked()
  } finally {
    await other.close()
  }
})

for (const undo of [false, true]) {
  test(
    undo
      ? 'после отмены завершения можно сверить название и отметки без нового повтора'
      : 'после завершения можно сверить новое название и отметки, сохранив повтор',
    async ({ page, context, browser }) => {
      const other = await browser.newPage({ timezoneId: 'UTC' })
      try {
        const { title, card, second } = await openReadingsOnTwoDevices(
          page,
          other,
          true,
        )
        await page.setViewportSize({ width: 1280, height: 720 })
        await context.setOffline(true)
        await card.getByRole('checkbox', { name: 'Дом 1 — Газ' }).check()
        await card.getByRole('button', { name: 'Завершить задачу' }).click()
        await page.getByRole('button', { name: 'Всё равно завершить' }).click()
        const today = page.getByRole('button', {
          name: 'Выполнено сегодня',
          exact: true,
        })
        const menu = async (name: string) => {
          await expect(today).toBeVisible()
          if ((await today.getAttribute('aria-expanded')) !== 'true')
            await today.click()
          await today
            .locator('xpath=ancestor::section[1]')
            .getByRole('button', { name: 'Действия с задачей ' + name })
            .click()
        }
        await menu(title)
        await page.getByRole('menuitem', { name: 'Редактировать' }).click()
        const edit = page.getByRole('dialog', { name: 'Редактировать задачу' })
        const next = 'Показания за месяц'
        await edit.getByLabel('Задача', { exact: true }).fill(next)
        await edit
          .getByRole('button', { name: 'Сохранить', exact: true })
          .click()
        await expect(edit).toHaveCount(0)
        if (undo) {
          await menu(next)
          await page
            .getByRole('menuitem', { name: 'Вернуть', exact: true })
            .click()
        }
        const changed = other.waitForResponse((r) =>
          r.url().endsWith('/checklist'),
        )
        await second.getByRole('checkbox', { name: 'Дом 2 — Свет' }).check()
        expect((await changed).status()).toBe(200)
        const completed: string[] = []
        page.on('request', (req) => {
          if (req.method() === 'PATCH' && req.url().endsWith('/status'))
            completed.push(req.url())
        })
        const panel = page.getByRole('complementary', {
          name: 'Несинхронизированные изменения',
        })
        await context.setOffline(false)
        await expect(panel).toContainText(
          'Несинхронизированные изменения (' + (undo ? 4 : 3) + ')',
        )
        await page.reload()
        await page.setViewportSize({ width: 320, height: 568 })
        await panel.getByText(/Несинхронизированные изменения \(/).click()
        const apply = panel.getByRole('button', {
          name: undo ? 'Применить выбранное' : 'Проверить и завершить',
        })
        await expect(apply).toBeDisabled()
        await expect(panel.getByRole('radio')).toHaveCount(2)
        await panel.getByRole('radio', { name: /На устройстве/ }).check()
        await apply.click()
        if (!undo)
          await page
            .getByRole('button', { name: 'Всё равно завершить' })
            .click()
        await expect(panel).toHaveCount(0)
        await page.reload()
        if (!undo) {
          await expect(today).toBeVisible()
          if ((await today.getAttribute('aria-expanded')) !== 'true')
            await today.click()
        }
        await page
          .getByRole('button', { name: 'Открыть карточку задачи ' + next })
          .click()
        await expect(
          card.getByRole('checkbox', { name: 'Дом 1 — Газ' }),
        ).toBeChecked()
        await expect(
          card.getByRole('checkbox', { name: 'Дом 2 — Свет' }),
        ).toBeChecked()
        await expect(
          card.getByRole('button', { name: 'Завершить задачу' }),
        ).toHaveCount(undo ? 1 : 0)
        expect(completed).toHaveLength(undo ? 0 : 1)
      } finally {
        await other.close()
      }
    },
  )
}

for (const undo of [false, true]) {
  test(
    undo
      ? 'офлайн-возврат не открывает заново месячную задачу, завершённую на другом устройстве'
      : 'две офлайн-отметки не затирают более позднюю отметку того же пункта',
    async ({ page, context, browser }) => {
      const other = await browser.newPage({ timezoneId: 'UTC' })
      try {
        const { title, card, second, open } = await openReadingsOnTwoDevices(
          page,
          other,
          true,
        )
        const finish = async (device: Page) => {
          await device
            .getByRole('dialog', { name: 'Карточка задачи' })
            .getByRole('button', { name: 'Завершить задачу' })
            .click()
          await device
            .getByRole('button', { name: 'Всё равно завершить' })
            .click()
        }
        await context.setOffline(true)
        const gas = { name: 'Дом 1 — Газ' }
        if (undo) {
          await finish(page)
          const today = page.getByRole('button', {
            name: 'Выполнено сегодня',
            exact: true,
          })
          await expect(today).toBeVisible()
          if ((await today.getAttribute('aria-expanded')) !== 'true')
            await today.click()
          await today
            .locator('xpath=ancestor::section[1]')
            .getByRole('button', { name: 'Действия с задачей ' + title })
            .click()
          await page
            .getByRole('menuitem', { name: 'Вернуть', exact: true })
            .click()
          await expect(
            page.getByRole('button', {
              name: 'Открыть карточку задачи ' + title,
            }),
          ).toBeVisible()
        } else {
          await card.getByRole('checkbox', gas).check()
          await expect(card.getByText('1 из 4')).toBeVisible()
          await card.getByRole('checkbox', gas).uncheck()
          await expect(card.getByText('0 из 4')).toBeVisible()
          await card
            .getByRole('button', { name: 'Закрыть', exact: true })
            .click()
        }
        const response = (device: Page) =>
          device.waitForResponse(
            (r) =>
              r.request().method() === 'PATCH' &&
              r.url().endsWith(undo ? '/status' : '/checklist'),
          )
        const changed = response(other)
        if (undo) await finish(other)
        else await second.getByRole('checkbox', gas).check()
        const remote = await changed
        expect(remote.status()).toBe(200)
        const task = taskRecordSchema.parse(await remote.json())
        const statusWrites: string[] = []
        page.on('request', (request) => {
          if (request.method() === 'PATCH' && request.url().endsWith('/status'))
            statusWrites.push(request.url())
        })
        const rejected = undo ? null : response(page)
        await context.setOffline(false)
        if (rejected) expect((await rejected).status()).toBe(409)
        const panel = page.getByRole('complementary', {
          name: 'Несинхронизированные изменения',
        })
        const summary = panel.getByText('Несинхронизированные изменения (2)')
        await expect(summary).toBeVisible()
        expect(statusWrites).toEqual([])
        await page.reload()
        await summary.click()
        await expect(panel.locator('time')).toHaveAttribute(
          'datetime',
          task.plannedDate!,
        )
        if (undo) {
          await expect(
            panel.getByRole('button', { name: 'Вернуть в работу' }),
          ).toBeVisible()
          await panel
            .getByRole('button', { name: 'Оставить завершённой' })
            .click()
        } else {
          const choice = panel.getByRole('checkbox')
          await expect(choice).toBeVisible()
          await expect(choice).not.toBeChecked()
          await panel
            .getByRole('button', { name: 'Оставить данные сервера' })
            .click()
        }
        await expect(panel).toHaveCount(0)
        await page.reload()
        if (undo) {
          const today = page.getByRole('button', {
            name: 'Выполнено сегодня',
            exact: true,
          })
          await expect(today).toBeVisible()
          if ((await today.getAttribute('aria-expanded')) !== 'true')
            await today.click()
          await expect(
            today
              .locator('xpath=ancestor::section[1]')
              .getByText(title, { exact: true }),
          ).toBeVisible()
        } else {
          await expect(
            (await open(page)).getByRole('checkbox', gas),
          ).toBeChecked()
        }
      } finally {
        await other.close()
      }
    },
  )
}

for (const mode of ['status', 'stage', 'closed-stage', 'finished-stage']) {
  const withStage = mode !== 'status'
  const finishStage = mode === 'finished-stage'
  const closed = mode === 'closed-stage'
  test(
    closed
      ? 'сохраняет офлайн-этап отдельно, если со второго устройства уже завершили повтор'
      : finishStage
        ? 'после перезагрузки и сверки завершает новый офлайн-этап ровно один раз'
        : withStage
          ? 'восстанавливает этап после конфликта отметок с двух устройств'
          : 'сверяет отметки с двух устройств перед завершением и заново показывает пропуски',
    async ({ page, context, browser }) => {
      const other = await browser.newPage({ timezoneId: 'UTC' })
      try {
        const { title, card, second } = await openReadingsOnTwoDevices(
          page,
          other,
          closed || finishStage,
        )
        await context.setOffline(true)
        await card.getByRole('checkbox', { name: 'Дом 1 — Газ' }).check()
        let stageDate = ''
        if (withStage) {
          await card
            .getByRole('button', { name: 'Действия с задачей ' + title })
            .click()
          await page
            .getByRole('menuitem', {
              name: 'Завершить и создать следующий этап',
            })
            .click()
          const stage = page.getByRole('dialog', {
            name: 'Завершить и создать этап',
          })
          await stage
            .getByRole('button', {
              name: finishStage ? 'Сегодня' : 'Завтра',
              exact: true,
            })
            .click()
          stageDate = await stage
            .getByLabel('Дата', { exact: true })
            .inputValue()
          await stage.getByRole('textbox').first().fill('Оплатить квитанцию')
          await stage
            .getByRole('button', { name: 'Создать', exact: true })
            .click()
        } else
          await card.getByRole('button', { name: 'Завершить задачу' }).click()
        const confirm = page.getByRole('dialog', {
          name: 'Остались неотмеченные пункты',
        })
        await confirm
          .getByRole('button', { name: 'Всё равно завершить' })
          .click()
        const stageNotice = page.getByText(
          'Следующий этап сохранён на устройстве',
        )
        if (withStage) await expect(stageNotice).toBeVisible()
        if (finishStage) {
          await page
            .getByRole('button', {
              name: 'Открыть карточку задачи Оплатить квитанцию',
              exact: true,
            })
            .click()
          const next = page.getByRole('dialog', { name: 'Карточка задачи' })
          await next.getByRole('button', { name: 'Завершить задачу' }).click()
          await expect(next).toBeHidden()
          await page.setViewportSize({ width: 320, height: 568 })
          const today = page.getByRole('button', {
            name: 'Выполнено сегодня',
            exact: true,
          })
          await expect(today).toBeVisible()
          if ((await today.getAttribute('aria-expanded')) !== 'true')
            await today.click()
          await expect(today).toHaveAttribute('aria-expanded', 'true')
          await page.setViewportSize({ width: 1280, height: 720 })
          const trigger = today
            .locator('xpath=ancestor::section[1]')
            .getByRole('button', { name: 'Действия с задачей ' + title })
          await trigger.click()
          const back = page.getByRole('menuitem', {
            name: 'Вернуть',
            exact: true,
          })
          await expect(
            page.getByRole('button', {
              name: 'Завершить цепочку',
              exact: true,
            }),
          ).toBeVisible()
          await back.click({ trial: true, timeout: 2500 })
          await page.keyboard.press('Escape')
          await expect(trigger).toBeFocused()
          await page.setViewportSize({ width: 390, height: 844 })
        }
        const changed = other.waitForResponse((r) =>
          r.url().endsWith(closed ? '/status' : '/checklist'),
        )
        if (closed) {
          await second.getByRole('button', { name: 'Завершить задачу' }).click()
          await other
            .getByRole('button', { name: 'Всё равно завершить' })
            .click()
        } else
          await second.getByRole('checkbox', { name: 'Дом 2 — Свет' }).check()
        expect((await changed).status()).toBe(200)
        const conflict = page.waitForResponse((r) =>
          r.url().endsWith('/checklist'),
        )
        await context.setOffline(false)
        expect((await conflict).status()).toBe(409)
        const panel = page.getByRole('complementary', {
          name: 'Несинхронизированные изменения',
        })
        if (finishStage) {
          await expect(panel).toContainText(
            'Несинхронизированные изменения (3)',
          )
          await page.reload()
        }
        await panel.getByText(/Несинхронизированные изменения \(/).click()
        if (finishStage) await expect(panel).toContainText('Завершить этап')
        await expect(
          panel.getByText('Дом 1 — Газ', { exact: true }),
        ).toBeVisible()
        if (withStage) await expect(stageNotice).toHaveCount(0)
        await expect(panel).not.toContainText('version conflict')
        if (closed) {
          await expect(panel).toContainText('Оплатить квитанцию')
          await panel
            .getByRole('button', { name: 'Создать этап без возврата' })
            .click()
          await panel.getByRole('button', { name: 'Назад к сверке' }).click()
          await panel
            .getByRole('button', { name: 'Создать этап без возврата' })
            .click()
          const restored = page.waitForResponse((r) =>
            r.url().endsWith('/next-stage'),
          )
          await panel
            .getByRole('button', { name: 'Оставить как есть и создать этап' })
            .click()
          const response = await restored
          expect(response.request().postDataJSON()).toMatchObject({
            completeCurrent: false,
          })
          const { currentTask, nextTask } = taskNextStageResponseSchema.parse(
            await response.json(),
          )
          expect(currentTask.status).toBe('done')
          expect(currentTask.checklist?.[0]?.items[0]?.checked).toBe(false)
          expect(nextTask).toMatchObject({
            title: 'Оплатить квитанцию',
            plannedDate: stageDate,
            status: 'todo',
            previousTaskId: currentTask.id,
          })
          await expect(panel).toHaveCount(0)
          await page.reload()
          await expect(
            page.getByRole('button', { name: 'Новая задача' }),
          ).toBeVisible()
          await expect(panel).toHaveCount(0)
          return
        }
        await panel.getByRole('checkbox').uncheck()
        if (withStage) await expect(panel).toContainText('Оплатить квитанцию')
        const review = panel.getByRole('button', {
          name: withStage
            ? 'Проверить и создать этап'
            : 'Проверить и завершить',
        })
        await review.click()
        await expect(confirm).toContainText('Дом 1 — Газ')
        await confirm
          .getByRole('button', { name: 'Вернуться к списку' })
          .click()
        await panel.getByRole('checkbox').check()
        await review.click()
        await expect(confirm.getByRole('listitem')).toHaveText([
          'Дом 1 — Свет',
          'Дом 2 — Газ',
        ])
        const childWrite = finishStage
          ? page.waitForResponse(
              (r) =>
                r.request().method() === 'PATCH' && r.url().endsWith('/status'),
            )
          : null
        const result = page.waitForResponse((r) =>
          r.url().endsWith(withStage ? '/next-stage' : '/status'),
        )
        await confirm
          .getByRole('button', {
            name: withStage
              ? 'Завершить и создать этап'
              : 'Всё равно завершить',
          })
          .click()
        const response: unknown = await (await result).json()
        const restoredStage = withStage
          ? taskNextStageResponseSchema.parse(response)
          : null
        if (restoredStage)
          expect(restoredStage.nextTask).toMatchObject({
            title: 'Оплатить квитанцию',
            status: 'todo',
          })
        expect(restoredStage?.currentTask ?? response).toMatchObject({
          status: 'done',
          checklist: [
            { items: [{ checked: true }, { checked: false }] },
            { items: [{ checked: false }, { checked: true }] },
          ],
        })
        if (childWrite) {
          const saved = taskRecordSchema.parse(await (await childWrite).json())
          expect(saved).toMatchObject({
            id: restoredStage?.nextTask.id,
            status: 'done',
            version: 2,
          })
        }
        await expect(panel).toHaveCount(0)
        if (withStage) await expect(stageNotice).toHaveCount(0)
      } finally {
        await other.close()
      }
    },
  )
}
