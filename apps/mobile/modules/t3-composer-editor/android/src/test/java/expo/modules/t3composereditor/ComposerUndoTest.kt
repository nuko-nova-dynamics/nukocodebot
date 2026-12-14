package expo.modules.t3composereditor

import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerUndoTest {
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication()).apply {
    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
  }

  @Test
  fun reportsHistoryActionOnlyDuringUndoAndRedo() {
    val observedChanges = mutableListOf<Pair<String, String?>>()
    val observedSelections = mutableListOf<String?>()
    editor.selectionListener = { _, _ ->
      observedSelections += editor.activeHistoryAction
    }
    editor.addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(
          text: CharSequence?,
          start: Int,
          count: Int,
          after: Int
        ) = Unit

        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) = Unit

        override fun afterTextChanged(editable: Editable?) {
          observedChanges += editable.toString() to editor.activeHistoryAction
        }
      },
    )

    editor.setText("")
    editor.text?.insert(0, "Yes")
    editor.text?.delete(0, editor.length())
    observedChanges.clear()
    observedSelections.clear()

    assertTrue(editor.onTextContextMenuItem(android.R.id.undo))
    assertEquals("Yes", editor.text.toString())
    assertNull(editor.activeHistoryAction)
    assertEquals(listOf("Yes" to "undo"), observedChanges)
    assertTrue(observedSelections.all { it == "undo" })

    observedChanges.clear()
    observedSelections.clear()
    assertTrue(editor.onTextContextMenuItem(android.R.id.redo))
    assertEquals("", editor.text.toString())
    assertNull(editor.activeHistoryAction)
    assertEquals(listOf("" to "redo"), observedChanges)
    assertTrue(observedSelections.all { it == "redo" })

    // Normal edit after undo/redo must never report a historyAction.
    observedChanges.clear()
    editor.text?.insert(0, "Yes")
    assertEquals(listOf("Yes" to null), observedChanges)
  }

  @Test
  fun hardwareKeyboardUndoAndRedoShortcutsReportHistoryAction() {
    val observedChanges = mutableListOf<Pair<String, String?>>()
    editor.addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(
          text: CharSequence?,
          start: Int,
          count: Int,
          after: Int
        ) = Unit

        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) = Unit

        override fun afterTextChanged(editable: Editable?) {
          observedChanges += editable.toString() to editor.activeHistoryAction
        }
      },
    )

    editor.setText("")
    editor.text?.insert(0, "1")
    editor.text?.delete(0, 1)
    observedChanges.clear()

    assertTrue(
      editor.onKeyShortcut(
        KeyEvent.KEYCODE_Z,
        KeyEvent(0, 0, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_Z, 0, KeyEvent.META_CTRL_ON),
      ),
    )
    assertEquals("1", editor.text.toString())
    assertEquals(listOf("1" to "undo"), observedChanges)
    assertNull(editor.activeHistoryAction)

    observedChanges.clear()
    assertTrue(
      editor.onKeyShortcut(
        KeyEvent.KEYCODE_Z,
        KeyEvent(
          0,
          0,
          KeyEvent.ACTION_DOWN,
          KeyEvent.KEYCODE_Z,
          0,
          KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON,
        ),
      ),
    )
    assertEquals("", editor.text.toString())
    assertEquals(listOf("" to "redo"), observedChanges)
    assertNull(editor.activeHistoryAction)
  }

  @Test
  fun readOnlyBlocksUndoAndRedoAndPayloadHelperOmitsNullHistoryAction() {
    editor.setText("")
    editor.text?.insert(0, "Yes")
    editor.text?.delete(0, editor.length())
    editor.readOnly = true

    assertFalse(editor.onTextContextMenuItem(android.R.id.undo))
    assertFalse(editor.onTextContextMenuItem(android.R.id.redo))
    assertEquals("", editor.text.toString())
    assertNull(editor.activeHistoryAction)

    val base = mapOf("value" to "Yes", "eventCount" to 1)
    assertEquals(base, withComposerHistoryAction(base, null))
    assertEquals(base + ("historyAction" to "undo"), withComposerHistoryAction(base, "undo"))
  }
}
