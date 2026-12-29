import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, props, run, theme } from "herdr";
import { findNode, resolvePanelTabs } from "./panels.js";

export default class PanelTabs extends View {
  render() {
    const t = theme();
    const viewProps = props() ?? {};
    const stackId = typeof viewProps.stack === "string" && viewProps.stack ? viewProps.stack : "panel-body";
    const bare = Boolean(viewProps.bare);
    const stackNode = findNode(layout(), stackId);
    const { tabs, activeId } = resolvePanelTabs(viewProps.panels, stackNode);

    return h_flex()
      .id("coco-panel-tabs")
      .size_full()
      .px(8)
      .gap(4)
      .items_center()
      .bg(bare ? t.background : t.chrome)
      .border_b(1)
      .border_color(t.border)
      .children(
        tabs.map((tab) => {
          const active = tab.id === activeId;
          return div()
            .id(`coco-panel-tab-${tab.id}`)
            .size(28)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(6)
            .accessibility_label(tab.label)
            .tooltip(tab.label)
            .when(active, (el) => el.bg(t.selected))
            .text_color(active ? t.foreground : t.muted)
            .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
            .on_click(() => {
              if (!active) {
                run("layout.select", { stack: stackId, child: tab.id });
              }
            })
            .child(
              tab.icon
                ? svg(tab.icon).size(15)
                : div().text_size(11).font_semibold().child(tab.label.slice(0, 1).toUpperCase())
            );
        })
      );
  }
}
