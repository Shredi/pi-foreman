import { View, div } from "gpui-kit";
import { theme } from "herdr";

// A stub for one release: the pages moved into the sidebar mod (pi-foreman), so a layout that still lists this block keeps loading.
export default class PlanStub extends View { render() { return div().p(10).text_size(12).text_color(theme().muted).child("Pages are in the sidebar now (buttons on each session card). You can remove this block from your layout."); } }
