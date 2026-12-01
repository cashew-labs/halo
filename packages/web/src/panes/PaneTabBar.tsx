import { TabBar, type TabBarProps } from "maui";
import { paneTabDragType } from "./paneDrag.js";
import { usePaneStyles } from "./paneStyles.js";

export function PaneTabBar(props: TabBarProps) {
  const chrome = usePaneStyles();

  return (
    <div className={chrome.tabs}>
      <TabBar
        {...props}
        items={props.items.map((item) => ({
          ...item,
          isDraggable: item.isDraggable ?? true,
        }))}
        className={chrome.nativeTabBar}
        onItemDragStart={(tabId, event) => {
          event.dataTransfer.setData(paneTabDragType, tabId);
          props.onItemDragStart?.(tabId, event);
        }}
      />
    </div>
  );
}
