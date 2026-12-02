// Journey: a user saves a note in the browser and finds it again from the note list.
// Shape reference for ~/.claude/skills/scout/references/journeys.md: own data with a run-unique name, elements found by
// role and name, waits on what the user sees, the end state read back through a second view, no sleeps.
import { expect, test } from '@playwright/test'

// The verify skill's journeys.sh sets JOURNEY_RUN_ID; every name this journey creates carries it.
const run = process.env.JOURNEY_RUN_ID ?? `${Date.now()}`
const title = `j-create-note-save-${run}`

test('a saved note opens again from All notes with its title and body', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New note' }).click()
  await page.getByRole('textbox', { name: 'Title' }).fill(title)
  await page.getByRole('textbox', { name: 'Body' }).fill('Tag and publish')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByRole('status', { name: 'Note saved' })).toBeVisible()

  // A save status alone is not proof: reopen the note from the list, as a user checking their work would.
  await page.getByRole('link', { name: 'All notes' }).click()
  await page.getByRole('link', { name: title }).click()
  await expect(page.getByRole('heading', { name: title })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Body' })).toHaveValue('Tag and publish')
})
