# GenUI wireframes

Use `Mock` to discuss where things go: panes, order, and relative size. It shows no real controls and nothing in it can be clicked. For a finished look, have a Worker build an HTML file and link its preview.

{{reference}}

## Rules

- Nest `Mock.Row` and `Mock.Col` for structure; use `Mock.Box` for each region.
- `size` is a share, not pixels. In a Row, sizes 1 and 3 give a quarter and three quarters of the width. In a Col, they divide the height.
- Label regions with what they hold: "Ticket list", not "Left panel". Keep labels under four words.
- For a sheet, drawer, or dialog, put a `Mock.Overlay` after the main Row or Col. It takes a label alone, or its own Row, Col, and Box parts.
- Give `tone="accent"` to the region under discussion and leave the rest neutral.
- Stop at the level being discussed. If the question is about panes, don't draw buttons.
- To compare layouts, switch between them with a `Select`. Say in Markdown which one you recommend and why.

## Compare layouts

Keep the preview beside the conversation: the user can read the file while replying.

```genui
const [layout, setLayout] = useState("beside")

<Card title="File preview position">
  <Select
    label="Layout"
    value={layout}
    onChange={setLayout}
    options={[{ value: "beside", label: "Beside" }, { value: "below", label: "Below" }]}
  />
  {layout === "beside" ? (
    <Mock>
      <Mock.Row>
        <Mock.Box label="Projects" />
        <Mock.Col size={3}>
          <Mock.Box label="Conversation" size={5} />
          <Mock.Box label="Composer" />
        </Mock.Col>
        <Mock.Box label="File preview" size={3} tone="accent" />
      </Mock.Row>
    </Mock>
  ) : (
    <Mock>
      <Mock.Row>
        <Mock.Box label="Projects" />
        <Mock.Col size={6}>
          <Mock.Box label="Conversation" size={3} />
          <Mock.Box label="File preview" size={3} tone="accent" />
          <Mock.Box label="Composer" />
        </Mock.Col>
      </Mock.Row>
    </Mock>
  )}
  <Button onClick={() => eevee.draft(`Put the file preview ${layout} the conversation.`)}>
    Draft this choice
  </Button>
</Card>
```
