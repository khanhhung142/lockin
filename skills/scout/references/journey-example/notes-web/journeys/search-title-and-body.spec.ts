// Journey: a user finds a note they made by a word of its title and by a word of its body.
import { expect, test } from '@playwright/test'

const run = process.env.JOURNEY_RUN_ID ?? `${Date.now()}`
const title = `j-search-${run}`
const word = `budget${run}`

test('search finds a note by its title and by its body', async ({ page }) => {
  // Its own note, so the results it asserts are rows it made, never the seed's.
  await page.goto('/')
  await page.getByRole('button', { name: 'New note' }).click()
  await page.getByRole('textbox', { name: 'Title' }).fill(title)
  await page.getByRole('textbox', { name: 'Body' }).fill(`Draft ${word}`)
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByRole('status', { name: 'Note saved' })).toBeVisible()

  await page.getByRole('button', { name: 'Search' }).click()
  const box = page.getByRole('searchbox', { name: 'Search notes' })
  const results = page.getByRole('list', { name: 'Search results' })
  await box.fill(title)
  await expect(results.getByRole('link', { name: title })).toBeVisible()
  await box.fill(word)
  await expect(results.getByRole('link', { name: title })).toBeVisible()
})
